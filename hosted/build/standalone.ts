// Ajv's standalone output for the published schemas the Worker validates at run time (the two 0.1
// schemas, the DRAFT 0.2.0 record schema, and its $defs/reviewBlock for D.18), compiled with the
// checker's own Ajv configuration (src/spec/schema.ts, createAjv). The hosted build puts this
// module's text in place of src/spec/schema-validators.ts, so the Worker validates with the code
// Ajv would otherwise generate at run time with `new Function`, which Workers refuse.

import { _ } from 'ajv/dist/2020.js';
import standaloneModule from 'ajv/dist/standalone/index.js';
import {
  BLOCK_SCHEMA_FILE,
  createAjv,
  DRAFT_RECORD_SCHEMA_FILE,
  RECORD_SCHEMA_FILE,
  readSchema,
  schemaId,
} from '../../src/spec/schema.js';

// The standalone module is CommonJS; under NodeNext its default import is the module object.
const standaloneCode = standaloneModule.default;

export function standaloneValidators(): string {
  const ajv = createAjv({
    code: {
      source: true,
      esm: true,
      formats: _`require("ajv-formats/dist/formats").fullFormats`,
    },
  });
  ajv.addSchema(readSchema(DRAFT_RECORD_SCHEMA_FILE));
  const draftId = schemaId(DRAFT_RECORD_SCHEMA_FILE);
  const code = standaloneCode(ajv, {
    block: schemaId(BLOCK_SCHEMA_FILE),
    record: schemaId(RECORD_SCHEMA_FILE),
    draftRecord: draftId,
    reviewBlock: `${draftId}#/$defs/reviewBlock`,
  });
  return `${code}\nexport const PRECOMPILED = { block, record, draftRecord, reviewBlock };\n`;
}
