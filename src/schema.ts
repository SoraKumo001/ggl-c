import { getServiceDoc, resolveMethod } from "./discovery.js";

function expandSchema(
  schemas: Record<string, Record<string, unknown>>,
  refName: string,
  depth = 0,
  maxDepth = 3,
  seen = new Set<string>(),
): unknown {
  if (depth >= maxDepth || seen.has(refName)) {
    return { $ref: refName };
  }
  const def = schemas[refName];
  if (!def) return { $ref: refName };

  const nextSeen = new Set(seen);
  nextSeen.add(refName);

  const props = def.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props) return { type: def.type ?? "object", description: def.description };

  const compact: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(props)) {
    if (typeof prop.$ref === "string") {
      compact[key] = expandSchema(schemas, prop.$ref, depth + 1, maxDepth, nextSeen);
    } else if (
      prop.type === "array" &&
      prop.items &&
      typeof (prop.items as Record<string, unknown>).$ref === "string"
    ) {
      compact[key] = [
        expandSchema(
          schemas,
          (prop.items as Record<string, unknown>).$ref as string,
          depth + 1,
          maxDepth,
          nextSeen,
        ),
      ];
    } else {
      compact[key] = {
        type: prop.type,
        ...(prop.enum ? { enum: prop.enum } : {}),
        ...(prop.description ? { description: String(prop.description).slice(0, 120) } : {}),
      };
    }
  }
  return compact;
}

export async function inspectMethodSchema(
  segments: string[],
  maxDepth = 3,
  includeResponse = true,
) {
  const normalized =
    segments.length === 1 && segments[0].includes(".") ? segments[0].split(".") : segments;

  const [service, ...rest] = normalized;
  const doc = await getServiceDoc(service);
  const method = resolveMethod(doc, rest);

  return {
    command: `ggl-c ${service} ${rest.join(" ")}`,
    httpMethod: method.httpMethod,
    path: method.path,
    description: method.description,
    parameters: method.parameters ?? {},
    requestBody: method.request?.$ref
      ? expandSchema(doc.schemas ?? {}, method.request.$ref, 0, maxDepth)
      : null,
    ...(includeResponse
      ? {
          responseBody: method.response?.$ref
            ? expandSchema(doc.schemas ?? {}, method.response.$ref, 0, maxDepth)
            : null,
        }
      : {}),
  };
}
