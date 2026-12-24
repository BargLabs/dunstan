// Validation against the published schema files in spec/schema/, read from disk, so the schema a
// third party downloads is the schema these tests exercise. There is no hand-written copy.

import { Ajv2020, type ErrorObject, type Options } from 'ajv/dist/2020.js';
import ajvFormats from 'ajv-formats';
import { schemaText } from './schema-files.js';
import { PRECOMPILED } from './schema-validators.js';

// ajv-formats is CommonJS; under NodeNext its default import is the module object, whose `default`
// member is the plugin.
const addFormats = ajvFormats.default;

export const BLOCK_SCHEMA_FILE = 'handback-block-0.1.schema.json';
export const RECORD_SCHEMA_FILE = 'record-0.1.schema.json';
export const DRAFT_RECORD_SCHEMA_FILE = 'record-0.2-draft.schema.json';

export interface SchemaError {
  code: 'schema_violation';
  pointer: string;
  keyword: string;
  message: string;
}

export function readSchema(file: string): Record<string, unknown> {
  return JSON.parse(schemaText(file)) as Record<string, unknown>;
}

// A compiled validator: Ajv's, or the same code precompiled (src/spec/schema-validators.ts).
export interface Validator {
  (data: unknown): boolean;
  errors?: ErrorObject[] | null | undefined;
}

export interface SchemaValidators {
  block: Validator;
  record: Validator;
  draftRecord?: Validator;
  reviewBlock?: Validator;
}

export function schemaId(file: string): string {
  return readSchema(file).$id as string;
}

// The one Ajv configuration. `extra` adds code-generation options only (the hosted build's
// standalone output); it never changes what validates.
export function createAjv(extra: Pick<Options, 'code'> = {}): Ajv2020 {
  // strictSchema refuses unknown keywords, so a misspelled keyword in a published schema fails
  // here instead of being ignored. strictTypes and strictTuples are Ajv-only style rules (a
  // `type` beside every `properties`; a fixed tuple length), not JSON Schema, so they are off: the
  // record's subject is a one- or two-item tuple on purpose.
  const ajv = new Ajv2020({
    allErrors: true,
    strictSchema: true,
    strictNumbers: true,
    strictTypes: false,
    strictTuples: false,
    strictRequired: false,
    ...extra,
  });
  addFormats(ajv);
  ajv.addSchema(readSchema(BLOCK_SCHEMA_FILE));
  ajv.addSchema(readSchema(RECORD_SCHEMA_FILE));
  return ajv;
}

export function compileValidators(): SchemaValidators {
  const ajv = createAjv();
  return {
    block: ajv.getSchema(schemaId(BLOCK_SCHEMA_FILE)) as Validator,
    record: ajv.getSchema(schemaId(RECORD_SCHEMA_FILE)) as Validator,
  };
}

let validators: SchemaValidators | undefined;

function load(): SchemaValidators {
  validators ??= PRECOMPILED ?? compileValidators();
  return validators;
}

function toSchemaErrors(errors: ErrorObject[] | null | undefined): SchemaError[] {
  return (errors ?? []).map((e) => ({
    code: 'schema_violation',
    pointer: e.instancePath,
    keyword: e.keyword,
    message: e.message ?? e.keyword,
  }));
}

export function validateBlock(value: unknown): SchemaError[] {
  const validate = load().block;
  return validate(value) ? [] : toSchemaErrors(validate.errors);
}

export function validateRecord(value: unknown): SchemaError[] {
  const validate = load().record;
  return validate(value) ? [] : toSchemaErrors(validate.errors);
}

// The DRAFT 0.2.0 record schema, which refers into the 0.1 one. In the hosted Worker bundle,
// `draftRecord` and `reviewBlock` come from PRECOMPILED (hosted/build/standalone.ts) so Workers
// never invoke Ajv's runtime codegen; elsewhere they are compiled at first use.
let draftRecord: Validator | undefined;
let draftBlock: Validator | undefined;
let reviewBlock: Validator | undefined;

function draftValidators(): { record: Validator; block: Validator; review: Validator } {
  if (draftRecord === undefined || draftBlock === undefined || reviewBlock === undefined) {
    const ajv = createAjv();
    ajv.addSchema(readSchema(DRAFT_RECORD_SCHEMA_FILE));
    const id = schemaId(DRAFT_RECORD_SCHEMA_FILE);
    draftRecord = ajv.getSchema(id) as Validator;
    draftBlock = ajv.getSchema(`${id}#/$defs/handbackBlock`) as Validator;
    reviewBlock = ajv.getSchema(`${id}#/$defs/reviewBlock`) as Validator;
  }
  return { record: draftRecord, block: draftBlock, review: reviewBlock };
}

// A review block (DRAFT 0.2.0, D.18): `$defs/reviewBlock` of the DRAFT record schema.
export function validateReviewBlock(value: unknown): SchemaError[] {
  const validate = PRECOMPILED?.reviewBlock ?? draftValidators().review;
  return validate(value) ? [] : toSchemaErrors(validate.errors);
}

export function validateDraftRecord(value: unknown): SchemaError[] {
  const validate = PRECOMPILED?.draftRecord ?? draftValidators().record;
  return validate(value) ? [] : toSchemaErrors(validate.errors);
}

// A DRAFT block (DRAFT 0.2.0, D.15): `$defs/handbackBlock` of the DRAFT record schema.
export function validateDraftBlock(value: unknown): SchemaError[] {
  const validate = draftValidators().block;
  return validate(value) ? [] : toSchemaErrors(validate.errors);
}

// The GitLab profile 0.1 record schema (spec/claim-format.md, "GitLab profile 0.1"), which refers
// into the 0.1 record schema and admits a record of the DRAFT predicate type too. Compiled at first
// use, like the DRAFT 0.2.0 one: the hosted Worker writes GitHub records only.
export const GITLAB_RECORD_SCHEMA_FILE = 'record-gitlab-0.1.schema.json';

let gitlabRecord: Validator | undefined;

export function validateGitlabRecord(value: unknown): SchemaError[] {
  if (gitlabRecord === undefined) {
    const ajv = createAjv();
    ajv.addSchema(readSchema(GITLAB_RECORD_SCHEMA_FILE));
    gitlabRecord = ajv.getSchema(schemaId(GITLAB_RECORD_SCHEMA_FILE)) as Validator;
  }
  return gitlabRecord(value) ? [] : toSchemaErrors(gitlabRecord.errors);
}

// The survey record schema (spec/claim-format.md, "Survey 0.1"), which refers into the 0.1 record
// schema. Compiled at first use, like the DRAFT 0.2.0 record schema.
export const SURVEY_SCHEMA_FILE = 'survey-0.1.schema.json';

let surveyRecord: Validator | undefined;

export function validateSurveyRecord(value: unknown): SchemaError[] {
  if (surveyRecord === undefined) {
    const ajv = createAjv();
    ajv.addSchema(readSchema(SURVEY_SCHEMA_FILE));
    surveyRecord = ajv.getSchema(schemaId(SURVEY_SCHEMA_FILE)) as Validator;
  }
  return surveyRecord(value) ? [] : toSchemaErrors(surveyRecord.errors);
}
