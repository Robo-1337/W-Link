export type Child = Node | string | false | undefined | null

/** Makes an element. Text goes in as text nodes, never as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag)
  const { class: className, ...rest } = props
  Object.assign(element, rest)
  if (className)
    element.className = className
  for (const child of children) {
    if (child !== false && child !== undefined && child !== null)
      element.append(child)
  }
  return element
}

/** An error's own words, without the prefix Electron puts before errors of the main process. */
export const errorText = (error: unknown) => String((error as Error)?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
