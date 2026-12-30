/** The live view in its own window (Pop out). */
import type { WLinkApi } from '../preload/index'

import { createLiveView } from './live-view'

declare global {
  interface Window { wlink: WLinkApi }
}

const live = createLiveView({ node: new URLSearchParams(location.search).get('node') ?? undefined, popped: true })
document.getElementById('live')!.append(live.element)

let titled = ''
async function poll() {
  try {
    live.update(await window.wlink.client.state())
    const name = document.querySelector<HTMLSelectElement>('[data-rd=node]')?.selectedOptions[0]?.textContent?.slice(2)
    const title = name ? `${name} · Live view` : 'Live view'
    if (title !== titled)
      document.getElementById('window-title')!.textContent = document.title = titled = title
  }
  catch {}
}
void poll().then(() => live.setVisible(true))
setInterval(() => void poll(), 1000)
