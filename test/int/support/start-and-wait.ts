// A host process of its own, for a test to kill: starts the container in argv[2] and stays.
import { dockerEnv } from "../../../src/kernel/docker/cli.ts";
import { docker } from "../../../src/kernel/docker/docker.ts";
import type { ContainerSpec } from "../../../src/kernel/docker/spec.ts";

const spec = JSON.parse(process.argv[2] ?? "") as ContainerSpec;
const container = await docker({ env: dockerEnv(process.env) }).start(spec);
console.log(container.id);
container.stdout.pipe(process.stderr);
await container.exit;
