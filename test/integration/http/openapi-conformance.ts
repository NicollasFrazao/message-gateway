import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';

/** The parts of the OpenAPI document the check reads. */
interface MediaTypeObject {
  schema: Record<string, unknown>;
}

interface ResponseObject {
  content?: Record<string, MediaTypeObject>;
}

interface OpenApiDocument {
  paths: Record<string, Record<string, { responses: Record<string, ResponseObject> }>>;
  components: Record<string, unknown>;
}

/** `ajv-formats` is CommonJS: under NodeNext its default import is the module, and the plugin is its `default`. */
const addFormats = addFormatsModule.default;

/** A regular expression that matches the concrete paths of an OpenAPI path template. */
function templatePattern(template: string): RegExp {
  const segments = template.split('/').map((segment) => (segment.startsWith('{') ? '[^/]+' : segment));

  return new RegExp(
    `^${segments.join('/')}$`,
    'u',
  );
}

/**
 * A client for `app.inject` that checks every response against the OpenAPI document the app serves:
 * the operation, the status and the media type must be documented, and the body must match its schema.
 *
 * @remarks
 * Every HTTP integration test calls through it, so the document cannot drift from what the API answers.
 */
export class ConformantClient {
  readonly #app: FastifyInstance;

  readonly #document: OpenApiDocument;

  readonly #ajv = new Ajv2020({
    strict: false,
    allErrors: true,
  });

  readonly #validators = new Map<string, ValidateFunction>();

  private constructor(
    app: FastifyInstance,
    document: OpenApiDocument,
  ) {
    this.#app = app;
    this.#document = document;
    addFormats(this.#ajv);
  }

  /** A client over `app`, which reads its document from `/v1/openapi.json`. */
  static async over(app: FastifyInstance): Promise<ConformantClient> {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/openapi.json',
    });

    const client = new ConformantClient(
      app,
      response.json<OpenApiDocument>(),
    );

    client.#check(
      'GET',
      '/v1/openapi.json',
      response,
    );

    return client;
  }

  /**
   * Sends the request and checks the response against the document.
   *
   * @throws {@link Error} when the operation, the status or the media type is not documented, or the body does not match.
   */
  async inject(options: InjectOptions & { url: string }): Promise<LightMyRequestResponse> {
    const response = await this.#app.inject(options);

    this.#check(
      options.method ?? 'GET',
      options.url,
      response,
    );

    return response;
  }

  #check(
    method: string,
    url: string,
    response: LightMyRequestResponse,
  ): void {
    const path = url.split('?')[0] ?? url;
    const template = Object.keys(this.#document.paths).find((candidate) => templatePattern(candidate).test(path));
    const operation = template === undefined ? undefined : this.#document.paths[template]?.[method.toLowerCase()];

    if (
      template === undefined
      || operation === undefined
    ) {
      throw new Error(`${method} ${path} is not in the OpenAPI document`);
    }

    const status = String(response.statusCode);
    const documented = operation.responses[status];

    if (documented === undefined) {
      throw new Error(`${method} ${template} answered ${status}, which the document does not list`);
    }

    if (documented.content === undefined) {
      if (response.body !== '') {
        throw new Error(`${method} ${template} answered ${status} with a body, which the document says it has none`);
      }

      return;
    }

    const mediaType = (response.headers['content-type'] ?? '').split(';')[0]?.trim() ?? '';
    const media = documented.content[mediaType];

    if (media === undefined) {
      throw new Error(`${method} ${template} ${status} answered ${mediaType}, which the document does not list`);
    }

    const key = `${method} ${template} ${status} ${mediaType}`;
    let validate = this.#validators.get(key);

    if (validate === undefined) {
      validate = this.#ajv.compile({
        ...media.schema,
        components: this.#document.components,
      });

      this.#validators.set(
        key,
        validate,
      );
    }

    if (!validate(response.json())) {
      throw new Error(`${key} does not match its schema: ${this.#ajv.errorsText(validate.errors)}\n${response.body}`);
    }
  }
}
