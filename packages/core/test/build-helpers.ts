export default async function setup(): Promise<void> {
  const { buildHelpers } = await import(new URL('../../../native/helpers/build.mjs', import.meta.url).href) as { buildHelpers: () => unknown }
  buildHelpers()
}
