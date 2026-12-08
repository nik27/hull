import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		projects: [
			{
				test: {
					name: "unit",
					include: ["test/unit/**/*.test.ts"],
					exclude: configDefaults.exclude,
				},
			},
			{
				test: {
					name: "int",
					include: ["test/int/**/*.int.test.ts"],
					exclude: configDefaults.exclude,
					// Fails the run, rather than skipping it, when Docker is not there.
					globalSetup: ["test/int/global-setup.ts"],
					testTimeout: 60_000,
					hookTimeout: 900_000,
					fileParallelism: false,
				},
			},
			{
				test: {
					// Paid: run by hand with a real key, `pnpm live`.
					name: "live",
					include: ["test/live/**/*.live.test.ts"],
					globalSetup: ["test/int/global-setup.ts"],
					testTimeout: 300_000,
					hookTimeout: 900_000,
				},
			},
		],
	},
});
