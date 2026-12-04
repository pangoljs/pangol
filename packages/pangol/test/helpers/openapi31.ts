// Structural OpenAPI 3.1.0 + JSON Schema 2020-12 validator for `pangol openapi` output.
// Keeps zero external dependencies while verifying spec invariants and $ref integrity.
type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'])
const SCHEMA_TYPES = new Set(['null', 'boolean', 'object', 'array', 'number', 'string', 'integer'])

function assertJsonSchema(schema: unknown, at: string, components: Obj): void {
  if (typeof schema === 'boolean') return
  if (!isObj(schema)) throw new Error(`${at}: schema must be an object or boolean`)
  if ('$ref' in schema) {
    const ref = schema['$ref']
    if (typeof ref !== 'string' || !ref.startsWith('#/components/schemas/')) throw new Error(`${at}: unsupported $ref ${String(ref)}`)
    const name = ref.slice('#/components/schemas/'.length)
    const schemas = components['schemas']
    if (!isObj(schemas) || !(name in schemas)) throw new Error(`${at}: broken $ref ${ref}`)
    return
  }
  if ('type' in schema) {
    const t = schema['type']
    if (typeof t === 'string') {
      if (!SCHEMA_TYPES.has(t)) throw new Error(`${at}: invalid schema type "${t}"`)
    } else if (Array.isArray(t)) {
      if (t.length === 0 || !t.every((x) => typeof x === 'string' && SCHEMA_TYPES.has(x))) throw new Error(`${at}: invalid type array`)
    } else throw new Error(`${at}: invalid type`)
  }
  if ('pattern' in schema) {
    if (typeof schema['pattern'] !== 'string') throw new Error(`${at}: pattern must be a string`)
    new RegExp(schema['pattern'], 'u')
  }
  if ('enum' in schema && (!Array.isArray(schema['enum']) || schema['enum'].length === 0)) throw new Error(`${at}: enum must be non-empty array`)
  if ('required' in schema && (!Array.isArray(schema['required']) || !schema['required'].every((r) => typeof r === 'string'))) {
    throw new Error(`${at}: required must be string[]`)
  }
  if ('properties' in schema) {
    if (!isObj(schema['properties'])) throw new Error(`${at}: properties must be an object`)
    for (const [k, v] of Object.entries(schema['properties'])) assertJsonSchema(v, `${at}.properties.${k}`, components)
  }
  if ('items' in schema) assertJsonSchema(schema['items'], `${at}.items`, components)
  if ('additionalProperties' in schema) assertJsonSchema(schema['additionalProperties'], `${at}.additionalProperties`, components)
}

export function validateOpenApi31(doc: unknown): void {
  if (!isObj(doc)) throw new Error('OpenAPI document must be an object')
  if (doc['openapi'] !== '3.1.0') throw new Error(`expected openapi "3.1.0", got ${String(doc['openapi'])}`)
  if (typeof doc['jsonSchemaDialect'] !== 'string' || !doc['jsonSchemaDialect'].startsWith('https://spec.openapis.org/oas/3.1/')) {
    throw new Error(`unexpected jsonSchemaDialect: ${String(doc['jsonSchemaDialect'])}`)
  }
  const info = doc['info']
  if (!isObj(info) || typeof info['title'] !== 'string' || info['title'] === '' || typeof info['version'] !== 'string' || info['version'] === '') {
    throw new Error('info.title and info.version must be non-empty strings')
  }
  const components = isObj(doc['components']) ? doc['components'] : {}
  const schemas = isObj(components['schemas']) ? components['schemas'] : {}
  for (const [name, s] of Object.entries(schemas)) assertJsonSchema(s, `components.schemas.${name}`, components)
  const securitySchemes = isObj(components['securitySchemes']) ? components['securitySchemes'] : {}
  for (const [name, s] of Object.entries(securitySchemes)) {
    if (!isObj(s) || typeof s['type'] !== 'string') throw new Error(`components.securitySchemes.${name}: missing type`)
  }

  const paths = doc['paths']
  if (!isObj(paths)) throw new Error('paths must be an object')
  const operationIds = new Set<string>()
  for (const [pathKey, pathItem] of Object.entries(paths)) {
    if (!pathKey.startsWith('/')) throw new Error(`path "${pathKey}" must start with "/"`)
    if (!isObj(pathItem)) throw new Error(`paths["${pathKey}"] must be an object`)
    const pathVars = new Set([...pathKey.matchAll(/\{([^}]+)\}/g)].map((m) => m[1] as string))
    for (const [method, op] of Object.entries(pathItem)) {
      if (!HTTP_METHODS.has(method)) throw new Error(`paths["${pathKey}"]: invalid method "${method}"`)
      if (!isObj(op)) throw new Error(`${method.toUpperCase()} ${pathKey}: operation must be an object`)
      if (typeof op['operationId'] === 'string') {
        if (operationIds.has(op['operationId'])) throw new Error(`duplicate operationId "${op['operationId']}"`)
        operationIds.add(op['operationId'])
      }
      if ('parameters' in op) {
        if (!Array.isArray(op['parameters'])) throw new Error(`${method} ${pathKey}: parameters must be an array`)
        const declaredPath = new Set<string>()
        for (const p of op['parameters']) {
          if (!isObj(p) || typeof p['name'] !== 'string' || typeof p['in'] !== 'string') throw new Error(`${method} ${pathKey}: invalid parameter`)
          if (p['in'] === 'path') {
            if (p['required'] !== true) throw new Error(`${method} ${pathKey}: path param "${p['name']}" must be required: true`)
            declaredPath.add(p['name'])
          }
          if ('schema' in p) assertJsonSchema(p['schema'], `${method} ${pathKey}.param.${p['name']}`, components)
        }
        for (const v of pathVars) if (!declaredPath.has(v)) throw new Error(`${method} ${pathKey}: missing path parameter "${v}"`)
      } else if (pathVars.size > 0) {
        throw new Error(`${method} ${pathKey}: missing parameters for {${[...pathVars].join(', ')}}`)
      }
      if ('requestBody' in op) {
        const rb = op['requestBody']
        if (!isObj(rb) || !isObj(rb['content'])) throw new Error(`${method} ${pathKey}: invalid requestBody`)
        for (const [ct, media] of Object.entries(rb['content'])) {
          if (!isObj(media) || !('schema' in media)) throw new Error(`${method} ${pathKey}: requestBody.${ct} missing schema`)
          assertJsonSchema(media['schema'], `${method} ${pathKey}.requestBody.${ct}`, components)
        }
      }
      if ('security' in op) {
        if (!Array.isArray(op['security'])) throw new Error(`${method} ${pathKey}: security must be an array`)
        for (const req of op['security']) {
          if (!isObj(req)) throw new Error(`${method} ${pathKey}: security requirement must be an object`)
          for (const scheme of Object.keys(req)) {
            if (!(scheme in securitySchemes)) throw new Error(`${method} ${pathKey}: unknown security scheme "${scheme}"`)
          }
        }
      }
      const responses = op['responses']
      if (!isObj(responses) || Object.keys(responses).length === 0) throw new Error(`${method} ${pathKey}: responses must be non-empty`)
      for (const [status, res] of Object.entries(responses)) {
        if (!/^(default|[1-5][0-9]{2}|[1-5]XX)$/.test(status)) throw new Error(`${method} ${pathKey}: invalid response status "${status}"`)
        if (!isObj(res) || typeof res['description'] !== 'string') throw new Error(`${method} ${pathKey}: response ${status} missing description`)
        if (isObj(res['content'])) {
          for (const [ct, media] of Object.entries(res['content'])) {
            if (!isObj(media) || !('schema' in media)) throw new Error(`${method} ${pathKey}: response ${status}.${ct} missing schema`)
            assertJsonSchema(media['schema'], `${method} ${pathKey}.responses.${status}.${ct}`, components)
          }
        }
      }
    }
  }
}
