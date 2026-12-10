/** The directory of the main bundle, `<package>/dist` once built; a module of its own so that tests can place it. */
export const bundleDir = (): string => import.meta.dirname;
