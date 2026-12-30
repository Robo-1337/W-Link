/** Removes a test's folder. Electron's helper processes let go of their caches a moment after the app has ended. */
import { rmSync } from 'node:fs'

export async function removeFolder(folder) {
  for (let left = 40; ; left--) {
    try {
      return rmSync(folder, { recursive: true, force: true })
    }
    catch (error) {
      if (!left)
        return console.warn(`Could not remove ${folder}: ${error.message}`)
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }
}
