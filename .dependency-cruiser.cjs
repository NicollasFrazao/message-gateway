// Layer rules, checked by `npm run check:architecture`. The reasoning is in
// .context/docs/architecture.md, "Layer rules".
const COMPOSITION_ROOTS = '^src/(api|worker|migrate|create-account|maintenance|smoke-aws)\\.ts$';
// The standalone webhook verifier is an entry point for receivers, who import it from outside src/.
const WEBHOOK_VERIFIER = '^src/webhook-verify\\.ts$';

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'A cycle makes load order matter and the layers meaningless.',
      from: {},
      to: { circular: true },
    },
    {
      name: 'domain-imports-nothing',
      severity: 'error',
      comment: 'The domain is pure: no other layer, no npm package, no Node built-in.',
      from: { path: '^src/domain/' },
      to: { pathNot: '^src/domain/' },
    },
    {
      name: 'application-imports-only-domain',
      severity: 'error',
      comment: 'Use cases depend on the domain and on their own ports; no package, no Node built-in, no other layer.',
      from: { path: '^src/application/' },
      to: { pathNot: '^src/(application|domain)/' },
    },
    {
      name: 'adapters-do-not-import-each-other',
      severity: 'error',
      comment: 'HTTP, the worker and persistence meet only in the composition roots (src/api.ts, src/worker.ts, src/create-account.ts, src/maintenance.ts, src/smoke-aws.ts).',
      from: { path: '^src/(http|worker|infrastructure)/' },
      to: { path: '^src/(http|worker|infrastructure)/', pathNot: '^src/$1/' },
    },
    {
      name: 'config-only-in-composition-roots',
      severity: 'error',
      comment: 'The environment is read in one place, and only the composition roots ask for it.',
      from: { path: '^src/', pathNot: COMPOSITION_ROOTS },
      to: { path: '^src/config\\.ts$' },
    },
    {
      name: 'redis-only-in-infrastructure',
      severity: 'error',
      comment: 'Redis is an adapter detail: the rest of src/ reaches it through the RateLimiter port and the probe.',
      from: { path: '^src/', pathNot: '^src/infrastructure/' },
      to: { path: 'node_modules/ioredis/' },
    },
    {
      name: 'pg-only-in-infrastructure',
      severity: 'error',
      comment: 'SQL is an adapter detail: the rest of src/ reaches PostgreSQL through the application ports and the probe.',
      from: { path: '^src/', pathNot: '^src/infrastructure/' },
      to: { path: 'node_modules/(pg|pg-[^/]+)/' },
    },
    {
      name: 'aws-sdk-only-in-infrastructure',
      severity: 'error',
      comment: 'AWS is an adapter detail: the rest of src/ reaches a real provider through the Provider port.',
      from: { path: '^src/', pathNot: '^src/infrastructure/' },
      to: { path: 'node_modules/@aws-sdk/' },
    },
    {
      name: 'src-does-not-import-tests',
      severity: 'error',
      from: { path: '^src/' },
      to: { path: '^test/' },
    },
    {
      name: 'no-dev-dependencies-in-src',
      severity: 'error',
      comment: 'Production code must not need a devDependency at run time.',
      from: { path: '^src/' },
      to: { dependencyTypes: ['npm-dev'], dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'not-to-unresolvable',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true },
    },
    {
      name: 'no-orphans',
      severity: 'error',
      comment: 'A module nothing imports is dead code (entry points excepted).',
      from: {
        orphan: true,
        pathNot: [COMPOSITION_ROOTS, WEBHOOK_VERIFIER, '\\.d\\.ts$'],
      },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      extensions: ['.ts', '.js', '.mjs'],
    },
  },
};
