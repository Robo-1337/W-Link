# ASUS Fan Control (ASUS G551JM)

A small Windows app for the ASUS ROG G551JM (BIOS 205) and similar 2014–2015 ASUS laptops. It shows the temperature and fan level, and keeps the fans calmer with cooling profiles. It's one exe, with no install and no admin rights.

## What the laptop allows

It works through ASUS's ATK ACPI driver (`\\.\ATKACPI`, from ASUS's ATK Package):

| Device | What | Access |
| --- | --- | --- |
| `0x00110011` | Temperature from the BIOS's thermal sensor, in tenths of a Kelvin | read |
| `0x00110012` | Fan level: 0 off, 1 low, 2 medium, 3 high | read only: the BIOS rejects writes |

This BIOS has none of the newer ASUS fan IDs: no fan curves, fan modes or RPM sensors.

It does have an older fan function, AGFN group 0x13, read from its ACPI tables:

| Function | What |
| --- | --- |
| 5 | Fan count |
| 6 | Fan speed: tachometer RPM / 100 + 1 |
| 7 | Set the fan: `SFNV(fan, speed 0–255)`. Fan 0 hands every fan back to the BIOS. Fan 1 clears the embedded controller's auto bit (EC RAM `0x521`, bit 7) and sends the speed with EC command `0x84` |

AGFN needs a physical memory buffer. ASUS's own ATK Package provides one: the COM object `AGFNEX.ImpAGFNEx` (`AGFNEX64.dll`) talks to the `GFNEXSrv` service (SYSTEM, named pipe `atkgfnex_srv`), which maps a buffer with ASUS's `ASMMAP64` driver and calls the BIOS. The app uses that object. No third-party driver is involved, and no memory address is guessed.

**Confirmed on 2026-12-14, by ear:** the fan follows the speed. Moving Fixed speed between 0% and 100% audibly changed it. The BIOS's own speed reading stays frozen while the fan is manual, so the app can't show the real RPM in that mode. Under the BIOS's control the reading is live.

## Profiles

Profiles change how much heat the CPU makes, which is what the BIOS's fan control reacts to. They work through a power plan of the app's own, "ASUS Fan Control" (Windows' own plans are never changed):

| Profile | Turbo boost | Max processor state | Cooling policy |
| --- | --- | --- | --- |
| Silent | off | 80% | passive |
| Balanced | on | 100% | active (Windows' defaults) |
| Performance | aggressive | 100% | active |
| Auto | on | 50–100%, adjusted every 2 s to hold a target temperature (60–90 °C) | active |

On 2026-12-14, on the G551JM, 45 seconds of full load on all 8 threads gave these results:
- **Balanced:** reached 87 °C, and the fan rose to Medium.
- **Silent:** stayed at 66 °C, and the fan stayed Low.

## Fan modes

- **BIOS (automatic):** the default.
- **Fixed speed:** 0–100%.
- **Fan curve:** four temperature → speed points, interpolated.

The app sends the speed when it changes, every 30 s after that, and right after the laptop wakes from sleep. It hands the fan back to the BIOS:
- at 85 °C, until the temperature is under 78 °C again;
- when you pick BIOS, here or in the tray menu;
- when the app exits, or when it crashes on an error.

Calls to ASUS's fan service run on a thread of their own with a 4-second limit. If the service stops answering, the window stays responsive and the BIOS keeps the fan. That happens for a few minutes after a program using the service is force-closed. The app tries the service again every 30 s, and once it answers, your saved fan mode comes back.

## Use

- **Window:** temperature, fan level (or the speed the app set), a two-minute graph, profiles, the Auto target, fan modes, and Start with Windows.
  - Closing the window keeps the app running in the tray, where an icon shows the temperature; it says so the first time.
  - **Windows plan** goes back to your own power plan until you pick a profile again.
  - **Exit** (tray menu) hands back the fan and your power plan.
  - Only one copy runs: starting it again brings up the running window.
  - It's DPI-aware, so it stays sharp on scaled screens.
- **Command line:** `afc.exe` is the same program as a console app:
  - `--status`
  - `--profile silent|balanced|performance|auto [--target 70]`
  - `--restore`
  - `--fan auto|0-255 [--hold 10]` sets the fan, then hands it back to the BIOS after the hold.
  - `--exit` closes the running window properly.
  - `--uninstall` closes the app, then removes its power plan, autostart, shortcuts and settings, and goes back to Windows' Balanced plan. Delete the app's folder afterwards.
- **Install:** `install.ps1`, next to the two exes. It closes a running copy properly (never force-closing it unless it won't close), copies the exes to `%LOCALAPPDATA%\AsusFanControl`, adds Start menu and desktop shortcuts, and starts the app.
- **Settings:** `%LOCALAPPDATA%\AsusFanControl\settings.txt`. Damaged or out-of-range values fall back to defaults.
- **Errors:** anything that stops the app is logged to `error.log` in the same folder.

## Build

`build.cmd` builds `AsusFanControl.exe` (the window) and `afc.exe` (the command line) with the C# compiler that ships with Windows (.NET Framework 4).
