# Linotch

A GNOME Shell extension that renders a macOS-style notch at the top center of the primary monitor.

## Features

- **Scrollable expanded notch (hover to open)**:
  - **View 1 — Primary Date & Time**: Displays the current time on the left (24-hour or optional 12-hour AM/PM via settings), a small rounded mascot whose eyes follow your cursor in the center, and the written day and date on the right (`Day` / `dd of Month`).
  - **View 2 — Drag-and-Drop File Shelf** *(scroll over the notch, click the second page dot, or drag a file directly toward the notch)*: Drop files from Nautilus, browsers, or other apps onto the shelf, switch apps or workspaces, and drag individual files (or **Drag All**) straight out into your target app. Powered by a lightweight GTK4 Wayland/X11 helper ([shelfHelper.js](shelfHelper.js)) for full native `Gdk.FileList` & `text/uri-list` drag-and-drop support.
  - **View 3 — System Stats**: Shows live CPU, RAM, SSD, and GPU usage as hardware icons framed by circular capacity rings with usage percentages underneath.
  - **View 4 — Clipboard**: Shows the last 5 copied text snippets or images side by side (deduplicated—re-copying a matching item moves it to the front; click any item to copy it back to the clipboard).
  - **View 5 — Pomodoro**: Interactive Focus (`25:00`), Short Break (`05:00`), and Long Break (`15:00`) timer with a progress ring, cycle indicator, play/pause, reset, and phase skip controls.
  - **View 6 — Notifications**: Browse recent app notifications with app icon, sender/message preview, timestamps, one-click open, dismiss, and clear controls.
  - **View 7 — Audio Controls**: Reacts to any running MPRIS audio app (browsers, Spotify, VLC, MPV, etc.) with app icon, multi-app switcher when multiple players are active, track/tab name, back/play-pause/skip buttons, and a clickable seekable track bar.
- **Expanded app notifications**: Automatically expands the notch when desktop apps send notifications, showing the app icon on the left with the app name and notification text stacked on the right (hover pauses dismissal, click opens the app, right-click dismisses; overrides default top banners while keeping notifications in GNOME's tray).
- **Notch Voice Assistant (`Super + I` or `"Hey Assistant"`)**: Press `Super + I` (or enable the optional **`"Hey Assistant"`** hands-free wake word toggle in GNOME Extensions / Extension Manager settings for `"Hey/Hi/OK Assistant"`) to expand the notch into a focused assistant view featuring an enlarged centered mascot with a blue glow that pulses and tints purple as it hears your voice. Speak any command and pause briefly to execute it automatically—no AI required (press `Super + I` again at any time to dismiss). Powered by [voiceHelper.py](voiceHelper.py) (pre-warmed speech recognition with local Whisper offline fallback) and [voiceCommands.js](voiceCommands.js).
- **Notch themes** *(configurable in GNOME Extensions / Extension Manager)*:
  - **Solid** *(default)*: Pure solid black notch.
  - **Frosted Glass**: Dark obsidian frosted glass that blurs the live desktop and open windows behind the notch with a subtle frost rim.
  - **Liquid Glass**: Dark-toned refractive liquid glass powered by a custom GPU GLSL shader that bends, chromatically disperses, and dynamically morphs live light and colors behind the notch as it expands, switches views, or tracks the cursor.
- **Notch shape**: Switch between **MacOS** (bezel-attached notch with concave top shoulders) and **Pill** (floating pill that expands into a full rounded rectangle with matching `22px` corners) in GNOME Extensions / Extension Manager settings.
- **Idle notch width**: Choose between **Smaller** (2/3 width), **Default**, and **Larger** (4/3 width) for the compact idling notch in GNOME Extensions / Extension Manager settings.
- **Mascot shape**: Customize the Date & Time mascot in GNOME Extensions / Extension Manager settings between **Rectangle**, **Square**, **Circle**, **Star**, **Hexagon**, **Cloud**, and **Tooth** (all with smooth rounded corners).
- **Replaces default top-bar clock**: Automatically hides GNOME's built-in center Date & Time button in the top bar while enabled (in both primary-only and all-displays modes) and restores it when disabled.
- **Multi-display support**: Toggle **Show on all displays** in GNOME Extensions / Extension Manager settings to display the notch on every connected monitor or only on the primary display.
- **Compact in-notch notifications (no expansion)**: Shows brief color-coded icons, statuses, and progress bars directly inside the compact notch (and overrides the default bottom-of-screen GNOME OSD popup for volume, brightness, and microphone mute) when you toggle or adjust:
  - Wi-Fi
  - Bluetooth
  - Aeroplane Mode
  - Power Mode (`Saver`, `Balanced`, `Performance`)
  - Caps Lock & Num Lock
  - Audio Volume / Mute (overrides default system OSD)
  - Microphone Mute / Unmute (overrides default system OSD)
  - Screen Brightness (overrides default system OSD)
  - Camera In Use / Not in Use (PipeWire + V4L2 detection)
  - Night Light
  - Do Not Disturb
  - Workspace Switching

## Notch Voice Assistant (`Super + I` / `"Hey Assistant"`)

Press **`Super + I`** to open the voice assistant and **`Super + I`** again to close it. You can also turn on **Listen for "Hey Assistant"** under **Voice Assistant** in GNOME Extensions / Extension Manager settings (off by default) to keep the microphone listening in the background—say **`"Hey Assistant"`**, **`"Hi Assistant"`**, **`"OK Assistant"`**, or **`"Okay Assistant"`** to open the assistant ready for your next command, or chain it in one phrase like **`"Hey Assistant, open Firefox"`**.

The notch stays open while listening and automatically runs your command after a short pause (~0.4s) once you finish speaking. Say **`"Nevermind"`** at any time to cancel and collapse the notch immediately. If a spoken app or site cannot be found, `"App is unavailable"` is shown underneath the mascot and the assistant stays open so you can try again.

### Available Voice Commands

| Category | Example Commands |
| --- | --- |
| **Apps, Websites & Folders** | `"Open Firefox"`, `"Open VS Code"`, `"Close Firefox"` / `"Quit Spotify"` *(closes a running app)*, `"Open YouTube"`, `"Open GitHub"` *(resolves websites automatically via browser bookmarks/history & live TLD lookup without predefined URLs)*, `"Go to {website}"`, `"Visit {website}"`, `"Open Downloads"` / `"Documents"` / `"Pictures"` / `"Desktop"` / `"Music"` / `"Videos"` / `"Home"` |
| **Web Search** | `"Search {query}"`, `"Google {query}"`, `"DuckDuckGo {query}"`, `"Look up {query}"` |
| **Media Controls** | `"Play"` / `"Resume"`, `"Pause"` / `"Stop music"`, `"Play pause"`, `"Next track"` / `"Skip"`, `"Previous track"`, `"Switch player"` |
| **Volume & Microphone** | `"Volume up"`, `"Volume down"`, `"Set volume to 50"`, `"Mute"`, `"Unmute"`, `"Mute mic"`, `"Unmute mic"` |
| **Brightness** | `"Brightness up"`, `"Brightness down"`, `"Set brightness to 70"` |
| **System Toggles** | `"Turn on/off/toggle Wi-Fi"`, `"Bluetooth"`, `"Night Light"`, `"Do Not Disturb"` |
| **Power Modes** | `"Power saver"`, `"Balanced mode"`, `"Performance mode"` |
| **Pomodoro & Timers** | `"Start pomodoro"`, `"Pause pomodoro"`, `"Reset pomodoro"`, `"Skip break"` / `"Skip phase"`, `"Set a timer for 5 minutes"`, `"Timer for 30 seconds"`, `"Cancel timer"` |
| **Windows & Workspaces** | `"Next workspace"`, `"Previous workspace"`, `"Workspace 2"` / `"Go to workspace 3"`, `"Close window"`, `"Maximize"`, `"Unmaximize"`, `"Minimize"`, `"Fullscreen"`, `"Snap left"`, `"Snap right"`, `"Show overview"`, `"Show desktop"`, `"Take screenshot"` |
| **Notifications & Session** | `"Clear notifications"`, `"Lock screen"`, `"Sleep"` / `"Suspend"` |
| **Calculator** | `"Calculate 24 times 17"`, `"What is 15 percent of 200"` *(displays the answer directly underneath the mascot)* |

## Supported GNOME Shell Versions

GNOME Shell 45 – 51.

## Install & Enable

Symlink (or copy) this directory into your GNOME Shell extensions folder using the extension UUID (`linotch@linotch.dev`):

```bash
ln -s "$(pwd)" ~/.local/share/gnome-shell/extensions/linotch@linotch.dev
```

Then reload GNOME Shell:
- **Wayland**: Log out and log back in (or test right away in a nested session with `dbus-run-session -- gnome-shell --nested --wayland`).
- **X11**: Press `Alt+F2`, type `r`, and press `Enter`.

Enable the extension:

```bash

gnome-extensions enable linotch@linotch.dev
```

Or enable **Linotch** from the GNOME Extensions app.

## Screenshots
<img width="550" height="228" alt="Screenshot From 2026-12-24 11-56-35" src="https://github.com/user-attachments/assets/d16d946a-77fd-4243-9c5d-b61bc20685e0" />
<img width="550" height="228" alt="Screenshot From 2026-12-24 11-56-12" src="https://github.com/user-attachments/assets/a5a79a20-12cf-4c46-a6ec-8096a4dd6e42" />
<img width="550" height="228" alt="Screenshot From 2026-12-24 11-56-00" src="https://github.com/user-attachments/assets/0c41b5d5-039f-422b-88a6-e7f96bf732ea" />
<img width="550" height="228" alt="Screenshot From 2026-12-24 11-55-48" src="https://github.com/user-attachments/assets/f046962c-5a7d-4242-80c8-b392984d9d86" />
<img width="550" height="228" alt="Screenshot From 2026-12-24 11-55-33" src="https://github.com/user-attachments/assets/5dfbc137-b710-49da-a3ee-ea3dacaeb7d2" />
<img width="550" height="228" alt="Screenshot From 2026-12-24 11-55-24" src="https://github.com/user-attachments/assets/bf79875b-a062-4d87-a87a-6a440ff0e763" />
<img width="550" height="228" alt="Screenshot From 2026-12-24 11-54-21" src="https://github.com/user-attachments/assets/e4bcf5ab-9966-4034-bfa4-54125a099821" />
