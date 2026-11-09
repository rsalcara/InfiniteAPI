/** @jest-config-loader esbuild-register */
import type { Config } from 'jest'

const config: Config = {
	preset: 'ts-jest/presets/default-esm',
	testEnvironment: 'node',
	// Slow sqlite migrations and socket tests exceed the 5 s default on CI.
	testTimeout: 15_000,
	roots: ['<rootDir>/src', '<rootDir>/WAProto'],
	testMatch: ['<rootDir>/src/**/*.test.ts'],
	setupFiles: ['<rootDir>/jest.sqlite-error-realm.cjs'],
	extensionsToTreatAsEsm: ['.ts'],
	moduleNameMapper: {
		'^(\\.{1,2}/.*)\\.js$': '$1'
	},
	transform: {
		'^.+\\.tsx?$': [
			'ts-jest',
			{
				useESM: true,
				tsconfig: {
					module: 'esnext',
					allowJs: true,
					verbatimModuleSyntax: false,
					allowImportingTsExtensions: false
				}
			}
		],
		'^.+\\.js$': [
			'ts-jest',
			{
				useESM: true,
				tsconfig: {
					module: 'esnext',
					allowJs: true,
					verbatimModuleSyntax: false
				}
			}
		]
	},
	transformIgnorePatterns: ['node_modules/(?!(protobufjs|long|@protobufjs|@types/long|whatsapp-rust-bridge)/)']
}

export default config
