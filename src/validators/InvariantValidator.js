import jsonata from "jsonata";
import fsPromises from "node:fs/promises";
import path from "path";
import { NarrativeFinder } from "../narrative_processor/NarrativeFinder.js";
import { getLogger } from '../logger/logger.js';

import { fileURLToPath } from "url";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const log = getLogger('invariant');
/**
 * Validate that the narrative respects the invariant. Automatically place
 * the invariant at the place where the design makes the decision to engage
 * in the semantically invalid behavior.
 * 
 */
export default class InvariantValidator {

    constructor (narrativeIR, node, invariant, schema) {
        this.narrativeIR = narrativeIR;
        this.node = node;
        this.invariant = invariant;
        this.schema = schema;
        this.nodesToInsert = [];
    }

    async run() {
        log.info("");
        log.info("============================================");
        log.info(`Running the invariant validator: ${this.node.name}`);
        log.info("============================================");
        await this.validate();
        this.insertNodes();
        await this.writeUpdatedNarrativeToFile();
    }

    async writeUpdatedNarrativeToFile () {
        // Write the fetched schema to file for inspection
        const UPDATED_NARRATIVE_PATH = path.join(__dirname, "..", "..", "output", "updatedNarrative.json");
        await fsPromises.writeFile(UPDATED_NARRATIVE_PATH, JSON.stringify(this.narrativeIR, null, 4));
        log.info("Updated narrative written to file.");
    }

    async validate() {
        for (const invariant of this.invariant) {
            log.info("");
            log.info(`Processing invariant: ${invariant.property}`);
            await this.processInvariant(invariant);
        }
    }

    async processInvariant(invariant) {
        if (invariant.property === "structural_type") {
            await this.processStructuralType(invariant)
        } else {
            await this.processProperty(invariant);
        }
    }

    /**
     * Process the property by finding where it was last modified in the
     * narrative. Place the invariant where the design makes a decision to
     * engage in the semantically invalid behavior.
     * 
     * @param {Object} invariant Invariant being evaluated.
     */
    async processProperty(invariant) {
        const participantToCheck = invariant.participants[0];
        const propertyToCheck = invariant.property;
        const validValuesforProperty = invariant.condition;

        const initialBehavior = this.narrativeIR.initialBehavior;
        const behavior = await jsonata(`**[behaviorName= '${initialBehavior}']`).evaluate(this.narrativeIR);
        const startId = behavior.body[0].id;
        const endId = this.node.id;

        const alias = await jsonata(`args[argName = "${participantToCheck}"].value`).evaluate(this.node);

        // Find the narratives
        const finder = new NarrativeFinder(this.narrativeIR.narrative, startId, endId);
        await finder.run();

        for (const narrativeInfo of finder.foundNarratives.narratives) {
            if (!narrativeInfo.isValid) continue;

            const invariantNode = narrativeInfo.narrative.pop();
            
            let foundIndex;
            for (let i = 0; i < narrativeInfo.narrative.length; i++) {
                const node = narrativeInfo.narrative[i];

                // Check if the node updates the alias
                if (!("alias" in node) || node.alias.aliasName !== alias) continue;

                // Check f the node introduces the alias
                if (node.name === "introduce" && node?.alias?.aliasName === alias) {
                    foundIndex = i;
                    continue
                } 
                
                // Check if the node modifies the relevant property
                const schema = await this.schema.getPrimitiveSchema(node.name);
                if (!("modifies" in schema)) continue;
                if (Object.keys(schema["modifies"]).includes(propertyToCheck)) {
                    foundIndex = i;
                }
            }

            const foundNode = narrativeInfo.narrative[foundIndex];

            // TODO: The initial value could also violate the invariant
            
            let decisionNodeIndex, impulseNodeIndex;
            for (const [index, node] of narrativeInfo.narrative.entries()) {
                if (node.name === "if") decisionNodeIndex = index;
            }
            for (const [index, node] of narrativeInfo.narrative.entries()) {
                const schema = await this.schema.getPrimitiveSchema(node.name);
                if (schema.impulse ) impulseNodeIndex = index;
            }

            
            log.info(`Impulse node: ${narrativeInfo.narrative[impulseNodeIndex].name}`);
            log.info(`Decision node: if ${narrativeInfo.narrative[decisionNodeIndex].args[0].value}`);

            // Temporarily placing a message in place of the actual reasoning to select semantically valid narrative
            const invMessage =`Reason about world state for ${invariantNode.name} and property ${propertyToCheck}\n`;
            const tempDisplayNode = {
                "name": "terminal_display",
                "args": [
                    {
                        "argName": "message",
                        "argType": "const",
                        "value": invMessage
                    }   
                ]           
            }
            log.info(invMessage);

            this.nodesToInsert.push({
                decisionNodeId : narrativeInfo.narrative[decisionNodeIndex].id,
                nodeToInsert : tempDisplayNode
            });

            // Now we have the decision node and the impulse node, the invariant can
            // be placed at the decision node and semantic validity can be restored
            // by selecting a semantically valid narrative and returning to the
            // impulse node.
        }
        
    }


    /**
     * Process the structural type invariant.
     * 
     * @param {Object} invariant Invariant being evaluated.
     */
    async processStructuralType(invariant) {
        const participantToCheck = invariant.participants[0];
        const propertyToCheck = invariant.property;
        const validValuesforProperty = invariant.condition;

        const initialBehavior = this.narrativeIR.initialBehavior;
        const behavior = await jsonata(`**[behaviorName= '${initialBehavior}']`).evaluate(this.narrativeIR);
        const startId = behavior.body[0].id;
        const endId = this.node.id;

        // Get the alias for the property being evaluated
        const alias = await jsonata(`args[argName = "${participantToCheck}"].value`).evaluate(this.node);

        // Find the narratives
        const finder = new NarrativeFinder(this.narrativeIR.narrative, startId, endId);
        await finder.run();

        // log.info(JSON.stringify(finder.foundNarratives.report, null ,2));
        
        // Process all the found narratives to check for semantic validity
        let validNarrativeCount = 0;
        for (const narrativeInfo of finder.foundNarratives.narratives) {
            if (!narrativeInfo.isValid) continue;

            log.info(`  Narrative ${++validNarrativeCount}`);
            const invariantNode = narrativeInfo.narrative.pop();
            
            // Find the last time this alias was updated in the narrative
            let aliasNode = narrativeInfo.narrative.reverse().find((n) => "alias" in n && n.alias.aliasName === alias);

            let structType;
            if (aliasNode.name === "introduce") {
                // Query narrative for participant name and get the structural type argument
                const participantName = await jsonata(`**[argName= 'participant'].value`).evaluate(aliasNode);
                const query = `narrative[participantName='${participantName}'].body[name='${propertyToCheck}'].args[argName='value'].value`;
                structType = await jsonata(query).evaluate(this.narrativeIR);
            } else {
                // Get the structural type from the primitive (Ex. Add prim results in alias that has the structural type float or int)
                const schema = await this.schema.getPrimitiveSchema(aliasNode.name);
                structType = schema.properties.alias.properties.aliasStructuralType.const;
            }
                
            if (validValuesforProperty.includes(structType)){
                log.info(`  Struct type ${structType} of alias ${alias} satisfies the ${invariantNode.name} primitive's structural type invariant`);
            } else {
                log.info(`  Inconsistency identified: ${invariantNode.name} has invalid structural type ${structType} for alias ${alias}`);
            }
        }
    }

    /**
     * Recursively visits narrative tree and finds node with the id.
     * 
     * @param {Object} nodes 
     * @param {String} id 
     * @returns 
     */
    findNodeByID (nodes, id) {
        for (const [index, node] of nodes.entries()) {
            if (node.id  === id) {
                return {
                    node: node,
                    index: index
                }
            }
            if ("body" in node) {
                const found = this.findNodeByID(node.body, id);
                if (found) return found;
            }
            if ("else" in node) {
                const found = this.findNodeByID(node.else, id);
                if (found) return found;
            }
        }
    }

    /**
     * Inserts the relevant nodes into the narrative.
     * 
     * @returns 
     */
    insertNodes() {
        if (this.nodesToInsert.length == 0) return;
        
        log.info("Nodes to insert:");
        log.info(JSON.stringify(this.nodesToInsert, null, 2));

        for (const nodeInfo of this.nodesToInsert) {
            // Insert node before node with the decision ID.
            // This is a temporary synthesis (just display message), it will be replaced with the actual reasoning.

            // TODO: Remove duplicate reasoning (multiple narrative paths could lead to same inv placement)

            log.info(nodeInfo);

            log.info(`Inserting node: ${nodeInfo.nodeToInsert.args[0].value}`)
            const found = this.findNodeByID(this.narrativeIR.narrative, nodeInfo.decisionNodeId);

            if (!found) {
                log.info("Could not find the decision node");
                continue;
            }

            found.node.body.splice(0, 0, nodeInfo.nodeToInsert);
            log.info("Inserted node into narrative.")
        }
    }
}