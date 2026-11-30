export { buildSchemaIR, IR_VERSION } from './utils/client/buildSchemaIR.js';
export {
	applyClientContract,
	narrowSchemaIR,
	parseClientContract,
} from './utils/client/clientContract.js';
export {
	buildContractManifest,
	hashContractManifest,
	MANIFEST_VERSION,
} from './utils/client/contractManifest.js';
export { diffSchemaIR } from './utils/client/diffSchemaIR.js';
export { emitKotlinModule } from './utils/client/emitKotlin.js';
export { emitSwiftPackage } from './utils/client/emitSwift.js';
export { normalizeSyncProfiles } from './utils/client/syncProfiles.js';
export { assertSchemaIR } from './utils/client/validateSchemaIR.js';
