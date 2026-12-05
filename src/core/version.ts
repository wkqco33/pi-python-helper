import { readPackageVersion } from 'pi-helper-core';

/**
 * Report the version of the installed package so tool metadata does not drift
 * from `package.json` across releases.
 */
export const TOOL_VERSION = readPackageVersion(new URL('../../package.json', import.meta.url));
