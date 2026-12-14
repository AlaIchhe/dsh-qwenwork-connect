/**
 * Convert JSON Schema to Gemini OpenAPI Schema subset (aligned with `@ai-sdk/google`).
 */

import { isRecord } from '../http.js';

function isEmptyObjectSchema(schema: Record<string, unknown>): boolean {
  if (schema.type !== 'object') return false;
  const props = schema.properties;
  const hasProps = isRecord(props) && Object.keys(props).length > 0;
  return !hasProps && schema.additionalProperties === undefined;
}

export function convertJsonSchemaToGeminiOpenApiSchema(
  schema: unknown,
  isRoot = true,
): Record<string, unknown> | undefined {
  if (schema === null || schema === undefined) return undefined;
  if (typeof schema === 'boolean') {
    return { type: 'boolean', properties: {} };
  }
  if (!isRecord(schema)) return undefined;

  if (isEmptyObjectSchema(schema)) {
    if (isRoot) return undefined;
    return typeof schema.description === 'string' && schema.description !== ''
      ? { type: 'object', description: schema.description }
      : { type: 'object' };
  }

  const out: Record<string, unknown> = {};
  if (typeof schema.description === 'string' && schema.description !== '') {
    out.description = schema.description;
  }
  if (Array.isArray(schema.required)) {
    const req = schema.required.filter((item): item is string => typeof item === 'string');
    if (req.length > 0) out.required = req;
  }
  if (typeof schema.format === 'string' && schema.format !== '') {
    out.format = schema.format;
  }
  if (schema.const !== undefined) {
    out.enum = [schema.const];
  }

  if (Array.isArray(schema.type)) {
    const hasNull = schema.type.includes('null');
    const nonNull = schema.type.filter(
      (item): item is string => typeof item === 'string' && item !== 'null',
    );
    if (nonNull.length === 0) {
      out.type = 'null';
    } else if (nonNull.length === 1) {
      out.type = nonNull[0];
      if (hasNull) out.nullable = true;
    } else {
      out.anyOf = nonNull.map((t) => ({ type: t }));
      if (hasNull) out.nullable = true;
    }
  } else if (typeof schema.type === 'string' && schema.type !== '') {
    out.type = schema.type;
  }

  if (Array.isArray(schema.enum)) {
    out.enum = schema.enum;
  }

  if (isRecord(schema.properties)) {
    const props: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(schema.properties)) {
      const converted = convertJsonSchemaToGeminiOpenApiSchema(val, false);
      if (converted !== undefined) props[key] = converted;
    }
    out.properties = props;
  }

  if (schema.items !== undefined) {
    out.items = Array.isArray(schema.items)
      ? schema.items
          .map((item) => convertJsonSchemaToGeminiOpenApiSchema(item, false))
          .filter((item): item is Record<string, unknown> => item !== undefined)
      : convertJsonSchemaToGeminiOpenApiSchema(schema.items, false);
  }

  if (Array.isArray(schema.allOf)) {
    const allOf = schema.allOf
      .map((item) => convertJsonSchemaToGeminiOpenApiSchema(item, false))
      .filter((item): item is Record<string, unknown> => item !== undefined);
    if (allOf.length > 0) out.allOf = allOf;
  }

  if (Array.isArray(schema.anyOf)) {
    const hasNull = schema.anyOf.some((item) => isRecord(item) && item.type === 'null');
    const nonNull = schema.anyOf.filter((item) => !(isRecord(item) && item.type === 'null'));
    if (hasNull && nonNull.length === 1) {
      const converted = convertJsonSchemaToGeminiOpenApiSchema(nonNull[0], false);
      if (converted !== undefined) {
        out.nullable = true;
        Object.assign(out, converted);
      }
    } else {
      const converted = nonNull
        .map((item) => convertJsonSchemaToGeminiOpenApiSchema(item, false))
        .filter((item): item is Record<string, unknown> => item !== undefined);
      if (converted.length > 0) {
        out.anyOf = converted;
        if (hasNull) out.nullable = true;
      }
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const oneOf = schema.oneOf
      .map((item) => convertJsonSchemaToGeminiOpenApiSchema(item, false))
      .filter((item): item is Record<string, unknown> => item !== undefined);
    if (oneOf.length > 0) out.oneOf = oneOf;
  }

  if (typeof schema.minLength === 'number' && Number.isFinite(schema.minLength)) {
    out.minLength = schema.minLength;
  }

  return out;
}
