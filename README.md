# Linotch

A GNOME Shell extension that adds a macOS-style notch to the top center of your screen—complete with a scrollable widget shelf, live system stats, drag-and-drop file storage, notifications, media controls, and a built-in voice assistant.

![Linotch Preview](https://github.com/user-attachments/assets/d16d946a-77fd-4243-9c5d-b61bc20685e0)

> **Supported GNOME Shell Versions:** 45 – 51

---

## Install & Enable

1. Clone the repository into your GNOME Shell extensions folder:
   ```bash
   git clone https://github.com/jackfisher-og/Linotch.git ~/.local/share/gnome-shell/extensions/linotch@linotch.dev
   ```

2. Enable the extension:
   ```bash
   gnome-extensions enable linotch@linotch.dev
   ```

3. Log out and log back in to reload GNOME Shell and start using Linotch.

---

## Features

### Scrollable Expanded Notch
Hover over the notch to open it, then scroll or click the page dots to switch between 7 views:

1. **Primary Date & Time** — Shows the current time on the left (24-hour or optional 12-hour AM/PM), a rounded mascot in the center whose eyes follow your cursor, and the date on the right (`Day` / `dd of Month`).
2. **Drag-and-Drop File Shelf** — Drag a file toward the notch (or scroll to view 2) to drop files from Nautilus, browsers, or other apps. Switch apps or workspaces, then drag individual files—or **Drag All**—straight into your target app. Powered by [shelfHelper.js](shelfHelper.js) (GTK4 Wayland/X11) for native `Gdk.FileList` & `text/uri-list` support.
3. **System Stats** — Displays live CPU, RAM, SSD, and GPU usage as hardware icons framed by circular progress rings with percentages underneath.
4. **Clipboard** — Shows your last 5 copied text snippets or images side by side. Duplicate items automatically move to the front; click any item to copy it back.
5. **Pomodoro** — Interactive Focus (`25:00`), Short Break (`05:00`), and Long Break (`15:00`) timer with a progress ring, cycle indicator, and play/pause, reset, and skip controls.
6. **Notifications** — Browse recent app notifications with app icons, sender/message previews, timestamps, and one-click open, dismiss, and clear controls.
7. **Audio Controls** — Connects to any running MPRIS player (browsers, Spotify, VLC, MPV, etc.) with app icons, a multi-app switcher, track/tab name, playback buttons, and a clickable seek bar.

### Notifications & Status Indicators
* **Live camera & microphone indicators:** Displays a pulsing **green live dot** on the left side of the collapsed notch whenever your camera is running and a pulsing **orange live dot** on the right side whenever your microphone is active (automatically disappearing when the mic is muted, and hidden across all expanded views and status toasts).
* **Expanded app notifications:** Automatically expands the notch when apps send notifications, showing the app icon, name, and message. Hover pauses dismissal, left-click opens the app, and right-click dismisses. Overrides default top banners while keeping notifications in GNOME's tray.
* **Compact in-notch status indicators:** Shows brief color-coded icons, statuses, and progress bars directly inside the compact notch (and overrides GNOME's default bottom-of-screen OSD for volume, brightness, and mic mute) for:
  * Wi-Fi, Bluetooth & Aeroplane Mode
  * Power Mode (`Saver`, `Balanced`, `Performance`)
  * Caps Lock & Num Lock
  * Audio Volume / Mute & Microphone Mute / Unmute
  * Screen Brightness
  * Camera In Use / Not in Use (PipeWire + V4L2 detection)
  * Night Light & Do Not Disturb
  * Workspace Switching
* **Replaces default top-bar clock:** Automatically hides GNOME's built-in center Date & Time button while enabled (on both primary-only and all-displays modes) and restores it when disabled.

### Customization
Configure these options across the **Appearance**, **Display & Time**, and **Voice Assistant** panels in **GNOME Extensions** or **Extension Manager**:

| Setting | Options |
| --- | --- |
| **Themes** | **Solid** *(default pure black)*, **Frosted Glass** *(obsidian blur with subtle rim)*, **Liquid Glass** *(custom GPU GLSL shader that refracts and morphs behind the notch)* |
| **Notch Shape** | **MacOS** *(bezel-attached with concave top shoulders)* or **Pill** *(floating pill expanding to `22px` rounded corners)* |
| **Idle Notch Width** | **Smaller** (`2/3`), **Default**, or **Larger** (`4/3`) |
| **Mascot Shape** | **Rectangle**, **Square**, **Circle**, **Star**, **Hexagon**, **Cloud**, or **Tooth** *(all with smooth rounded corners)* |
| **Mascot Colour** | **White** *(default)*, **Sky Blue**, **Lavender Purple**, **Mint Green**, **Warm Amber**, **Soft Rose**, or **Electric Cyan** |
| **Mascot Glow Colour** | **Blue** *(default)*, **Purple**, **Emerald**, **Amber**, **Rose**, or **Cyan** *(each paired with a contrasting voice-reactive tint)* |
| **Multi-Display & Time** | Toggle **Show on all displays** and **Use 12-hour time** (AM/PM vs. 24-hour) |
| **Assistant Controls** | Record a custom **Assistant toggle shortcut** *(default `Super + I`, with one-click reset)*, enable/customize the **Wake word** *(default `assistant`)*, and toggle **Assistant sounds** |

---

## Voice Assistant (`Super + I` or Wake Word)

Press **`Super + I`** (or your custom shortcut) to expand the notch into the voice assistant view (press it again to dismiss). No AI is required—it is powered by [voiceHelper.py](voiceHelper.py) (pre-warmed speech recognition with local Whisper offline fallback) and [voiceCommands.js](voiceCommands.js).

* **Hands-free wake word (optional):** Turn on **Listen for wake word** under **Voice Assistant** in settings (off by default) and optionally change the wake word from its default (`assistant`). Say **`"Hey {wake word}"`**, **`"Hi {wake word}"`**, **`"OK {wake word}"`**, or **`"Okay {wake word}"`**—or chain a command right away like **`"Hey Assistant, open Firefox"`**.
* **Visual & audio feedback:** An enlarged centered mascot glows in your chosen glow colour and shifts tint as it hears you, then winks before collapsing. Optional sound effects play a soft bloop on expand/collapse and a chime when a command executes (toggleable in settings). Pause briefly (~0.4s) to run your command automatically.
* **Direct song playback:** Say **`"Play {song} on {app}"`** (e.g. `"Play Bohemian Rhapsody on Spotify"`)—or simply **`"Play {song}"`** to target your running or installed music app automatically. Resolves exact tracks with no API keys required and starts playback directly (including automatic MPRIS `OpenUri` + cold-start playback for Spotify and local players searching `~/Music`). Supports Spotify, YouTube Music, Tidal, Apple Music / Cider, Deezer, SoundCloud, Amazon Music, YouTube, and local players (VLC, Rhythmbox, mpv, Strawberry, Amberol, etc.).
* **Files, folders & image conversion:** Search and open local files or folders by name (including inside specific apps or your terminal), or say **`"Convert file {image} to {format}"`** to create a converted copy in the same directory without modifying or deleting the original. Supports converting common images (including `.svg`) to **`.png`, `.jpg`/`.jpeg`, `.webp`, `.ico`, `.bmp`, `.gif`, `.tiff`, `.avif`, `.tga`, and `.ppm`**.
* **Cancel or retry:** Say **`"Nevermind"`** at any time to cancel and collapse the notch. If an app, file, or format can't be handled, a status label (`"App is unavailable"`, `"{App} is not installed"`, or `"Unsupported file or app"`) appears below the mascot so you can try again.

### Available Voice Commands

| Category | Example Commands |
| --- | --- |
| **Apps & Websites** | `"Open Firefox"`, `"Open VS Code"`, `"Close Firefox"` / `"Quit Spotify"`, `"Open YouTube"`, `"Open GitHub"` *(auto-resolved via bookmarks/history & live TLD lookup)*, `"Go to {website}"`, `"Visit {website}"` |
| **Files & Folders** | `"Open file resume"`, `"Open resume in Documents"`, `"Open notes dot md"`, `"Open Linotch in VS Code"`, `"Open photo with GIMP"`, `"Open Downloads"` / `"Documents"` / `"{name} folder"`, `"Open Downloads in terminal"` / `"Open terminal in Linotch"` |
| **Image Conversion** | `"Convert file photo to jpg"`, `"Convert file logo to ico"`, `"Convert file banner in Pictures to webp"` *(creates a non-destructive copy in the same folder; supports `.png`, `.jpg`/`.jpeg`, `.webp`, `.ico`, `.bmp`, `.gif`, `.tiff`, `.avif`, `.tga`, `.ppm`)* |
| **Web Search** | `"Search {query}"`, `"Google {query}"`, `"DuckDuckGo {query}"`, `"Look up {query}"` |
| **Music & Media Controls** | `"Play Bohemian Rhapsody on Spotify"`, `"Play Blinding Lights on YouTube Music"`, `"Play {song} on Tidal / Apple Music / Deezer / SoundCloud / YouTube / VLC"`, `"Play {song}"` *(uses running or installed music app)*, `"Play"` / `"Resume"`, `"Pause"` / `"Stop music"`, `"Play pause"`, `"Next track"` / `"Skip"`, `"Previous track"`, `"Switch player"` |
| **Volume & Microphone** | `"Volume up"`, `"Volume down"`, `"Set volume to 50"`, `"Mute"`, `"Unmute"`, `"Mute mic"`, `"Unmute mic"` |
| **Brightness** | `"Brightness up"`, `"Brightness down"`, `"Set brightness to 70"` |
| **System Toggles** | `"Turn on/off/toggle Wi-Fi"`, `"Bluetooth"`, `"Night Light"`, `"Do Not Disturb"` |
| **Power Modes** | `"Power saver"`, `"Balanced mode"`, `"Performance mode"` |
| **Pomodoro & Timers** | `"Start pomodoro"`, `"Pause pomodoro"`, `"Reset pomodoro"`, `"Skip break"` / `"Skip phase"`, `"Set a timer for 5 minutes"`, `"Timer for 30 seconds"`, `"Cancel timer"` |
| **Windows & Workspaces** | `"Next workspace"`, `"Previous workspace"`, `"Workspace 2"` / `"Go to workspace 3"`, `"Close window"`, `"Maximize"`, `"Unmaximize"`, `"Minimize"`, `"Fullscreen"`, `"Snap left"`, `"Snap right"`, `"Show overview"`, `"Show desktop"`, `"Take screenshot"` |
| **Notifications & Session** | `"Clear notifications"`, `"Lock screen"`, `"Sleep"` / `"Suspend"` |
| **Calculator** | `"Calculate 24 times 17"`, `"What is 15 percent of 200"` *(shows the answer below the mascot)* |

---

## Screenshots

<p align="center">
  <img width="49%" alt="Linotch Screenshot 1" src="https://github.com/user-attachments/assets/d16d946a-77fd-4243-9c5d-b61bc20685e0" />
  <img width="49%" alt="Linotch Screenshot 2" src="https://github.com/user-attachments/assets/a5a79a20-12cf-4c46-a6ec-8096a4dd6e42" />
  <img width="49%" alt="Linotch Screenshot 3" src="https://github.com/user-attachments/assets/0c41b5d5-039f-422b-88a6-e7f96bf732ea" />
  <img width="49%" alt="Linotch Screenshot 4" src="https://github.com/user-attachments/assets/f046962c-5a7d-4242-80c8-b392984d9d86" />
  <img width="49%" alt="Linotch Screenshot 5" src="https://github.com/user-attachments/assets/5dfbc137-b710-49da-a3ee-ea3dacaeb7d2" />
  <img width="49%" alt="Linotch Screenshot 6" src="https://github.com/user-attachments/assets/bf79875b-a062-4d87-a87a-6a440ff0e763" />
  <img width="49%" alt="Linotch Screenshot 7" src="https://github.com/user-attachments/assets/e4bcf5ab-9966-4034-bfa4-54125a099821" />
</p>