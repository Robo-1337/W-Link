import * as v from 'valibot'
import { describe, expect, it } from 'vitest'

import { androidCommands, androidRequestSchema, requestSchema } from '../src/commands'

// The Android node (apps/android/node) answers these; a Windows node must keep refusing them as unknown.
describe('android commands', () => {
  it('parses the Android requests a client sends', () => {
    for (const request of [
      { cmd: 'android-apps', via: 'claude', query: 'thermal' },
      { cmd: 'android-install', project: 'apks', path: 'app-debug.apk', waitSeconds: 25 },
      { cmd: 'android-uninstall', package: 'io.thermalkit.console' },
      { cmd: 'android-launch', package: 'com.android.settings', activity: '.Settings' },
      { cmd: 'android-logcat', package: 'app.wlink.companion', lines: 200, filter: 'MyTag:D *:S' },
      { cmd: 'android-wireless', on: true },
    ])
      expect(v.safeParse(androidRequestSchema, request).success, request.cmd).toBe(true)
    expect(androidCommands.size).toBe(6)
  })

  it('refuses bad package names and paths outside the schema', () => {
    expect(v.safeParse(androidRequestSchema, { cmd: 'android-launch', package: 'not a package' }).success).toBe(false)
    expect(v.safeParse(androidRequestSchema, { cmd: 'android-install', project: '../x', path: 'a.apk' }).success).toBe(false)
    expect(v.safeParse(androidRequestSchema, { cmd: 'android-logcat', lines: 0 }).success).toBe(false)
  })

  it('is not part of what a Windows node accepts', () => {
    expect(v.safeParse(requestSchema, { cmd: 'android-apps' }).success).toBe(false)
  })
})
