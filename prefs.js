import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const THEMES = [
    {id: 'solid', label: 'Solid'},
    {id: 'frosted', label: 'Frosted Glass'},
    {id: 'liquid', label: 'Liquid Glass'},
];

const SHAPES = [
    {id: 'macos', label: 'MacOS'},
    {id: 'pill', label: 'Pill'},
];

const IDLE_WIDTHS = [
    {id: 'smaller', label: 'Smaller'},
    {id: 'default', label: 'Default'},
    {id: 'larger', label: 'Larger'},
];

const MASCOT_SHAPES = [
    {id: 'rectangle', label: 'Rectangle'},
    {id: 'square', label: 'Square'},
    {id: 'circle', label: 'Circle'},
    {id: 'star', label: 'Star'},
    {id: 'hexagon', label: 'Hexagon'},
    {id: 'cloud', label: 'Cloud'},
    {id: 'tooth', label: 'Tooth'},
];

const MASCOT_COLORS = [
    {id: 'white', label: 'White (Default)'},
    {id: 'blue', label: 'Sky Blue'},
    {id: 'purple', label: 'Lavender Purple'},
    {id: 'mint', label: 'Mint Green'},
    {id: 'amber', label: 'Warm Amber'},
    {id: 'rose', label: 'Soft Rose'},
    {id: 'cyan', label: 'Electric Cyan'},
];

const GLOW_COLORS = [
    {id: 'blue', label: 'Blue (Default)'},
    {id: 'purple', label: 'Purple'},
    {id: 'emerald', label: 'Emerald'},
    {id: 'amber', label: 'Amber'},
    {id: 'rose', label: 'Rose'},
    {id: 'cyan', label: 'Cyan'},
];

function formatShortcutLabel(accel) {
    if (!accel)
        return 'Disabled';
    const [ok, keyval, mods] = Gtk.accelerator_parse(accel);
    if (ok && keyval)
        return Gtk.accelerator_get_label(keyval, mods) || accel;
    return accel;
}

export default class LinotchPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const signalIds = [];

        const addSwitchRow = (group, key, title, subtitle) => {
            if (typeof Adw.SwitchRow === 'function') {
                const row = new Adw.SwitchRow({title, subtitle});
                settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
                group.add(row);
            } else {
                const row = new Adw.ActionRow({title, subtitle});
                const toggle = new Gtk.Switch({valign: Gtk.Align.CENTER});
                settings.bind(key, toggle, 'active', Gio.SettingsBindFlags.DEFAULT);
                row.add_suffix(toggle);
                row.set_activatable_widget(toggle);
                group.add(row);
            }
        };

        const addComboRow = (group, key, title, subtitle, items) => {
            const model = Gtk.StringList.new(items.map(item => item.label));
            const row = new Adw.ComboRow({title, subtitle, model});

            const syncFromSettings = () => {
                const current = settings.get_string(key);
                const idx = Math.max(0, items.findIndex(item => item.id === current));
                if (row.selected !== idx)
                    row.selected = idx;
            };

            syncFromSettings();

            row.connect('notify::selected', () => {
                const chosen = items[row.selected];
                if (chosen && settings.get_string(key) !== chosen.id)
                    settings.set_string(key, chosen.id);
            });

            signalIds.push(settings.connect(`changed::${key}`, syncFromSettings));
            group.add(row);
        };

        // Panel 1: Appearance
        const appearancePage = new Adw.PreferencesPage({
            title: 'Appearance',
            icon_name: 'preferences-desktop-appearance-symbolic',
        });
        window.add(appearancePage);

        const appearanceGroup = new Adw.PreferencesGroup({
            title: 'Appearance',
            description: 'Customize the visual material, shape, and mascot of the notch.',
        });
        appearancePage.add(appearanceGroup);

        addComboRow(
            appearanceGroup,
            'notch-theme',
            'Notch theme',
            'Choose between solid black, dark frosted glass, or refractive liquid glass',
            THEMES
        );
        addComboRow(
            appearanceGroup,
            'notch-shape',
            'Notch shape',
            'Choose between a MacOS-style top notch or a floating pill shape',
            SHAPES
        );
        addComboRow(
            appearanceGroup,
            'idle-width',
            'Idle notch width',
            'Adjust the width of the compact idling notch',
            IDLE_WIDTHS
        );
        addComboRow(
            appearanceGroup,
            'mascot-shape',
            'Mascot shape',
            'Choose the shape of the cursor-following mascot',
            MASCOT_SHAPES
        );
        addComboRow(
            appearanceGroup,
            'mascot-color',
            'Mascot colour',
            'Choose the body colour of the mascot',
            MASCOT_COLORS
        );
        addComboRow(
            appearanceGroup,
            'assistant-glow-color',
            'Mascot glow colour',
            'Choose the default glow colour around the mascot in the voice assistant',
            GLOW_COLORS
        );

        // Panel 2: Display & Time
        const displayPage = new Adw.PreferencesPage({
            title: 'Display & Time',
            icon_name: 'preferences-desktop-display-symbolic',
        });
        window.add(displayPage);

        const displayGroup = new Adw.PreferencesGroup({
            title: 'Display',
            description: 'Choose which displays show the Linotch notch.',
        });
        displayPage.add(displayGroup);

        addSwitchRow(
            displayGroup,
            'show-on-all-displays',
            'Show on all displays',
            'Display the notch on every connected monitor instead of only the primary display'
        );

        const clockGroup = new Adw.PreferencesGroup({
            title: 'Date & Time',
            description: 'Configure how the time is displayed on the main view.',
        });
        displayPage.add(clockGroup);

        addSwitchRow(
            clockGroup,
            'use-12-hour-time',
            'Use 12-hour time',
            'Display the clock in 12-hour (AM/PM) format instead of 24-hour format'
        );

        // Panel 3: Voice Assistant
        const voicePage = new Adw.PreferencesPage({
            title: 'Voice Assistant',
            icon_name: 'audio-input-microphone-symbolic',
        });
        window.add(voicePage);

        const voiceGroup = new Adw.PreferencesGroup({
            title: 'Voice Assistant',
            description: 'Configure the activation shortcut, wake word, and sound effects.',
        });
        voicePage.add(voiceGroup);

        // Assistant toggle shortcut recorder
        const shortcutRow = new Adw.ActionRow({
            title: 'Assistant toggle shortcut',
            subtitle: 'Click the button and press a key combination (Esc to cancel)',
        });

        const shortcutBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
            valign: Gtk.Align.CENTER,
        });

        let capturingShortcut = false;
        const shortcutBtn = new Gtk.Button({valign: Gtk.Align.CENTER});

        const syncShortcutLabel = () => {
            if (capturingShortcut) {
                shortcutBtn.set_label('Press keys…');
                return;
            }
            const list = settings.get_strv('toggle-mascot-shortcut');
            shortcutBtn.set_label(formatShortcutLabel(list[0] ?? ''));
        };
        syncShortcutLabel();
        signalIds.push(settings.connect('changed::toggle-mascot-shortcut', syncShortcutLabel));

        const keyController = new Gtk.EventControllerKey({
            propagation_phase: Gtk.PropagationPhase.CAPTURE,
        });
        keyController.connect('key-pressed', (_ctrl, keyval, _keycode, state) => {
            if (!capturingShortcut)
                return false;

            if (keyval === Gdk.KEY_Escape) {
                capturingShortcut = false;
                syncShortcutLabel();
                return true;
            }

            const modifierKeys = new Set([
                Gdk.KEY_Shift_L, Gdk.KEY_Shift_R,
                Gdk.KEY_Control_L, Gdk.KEY_Control_R,
                Gdk.KEY_Alt_L, Gdk.KEY_Alt_R,
                Gdk.KEY_Super_L, Gdk.KEY_Super_R,
                Gdk.KEY_Meta_L, Gdk.KEY_Meta_R,
            ]);
            if (modifierKeys.has(keyval))
                return true;

            const mask = state & Gtk.accelerator_get_default_mod_mask();
            if (mask === 0)
                return true;

            const accel = Gtk.accelerator_name(keyval, mask);
            if (accel)
                settings.set_strv('toggle-mascot-shortcut', [accel]);

            capturingShortcut = false;
            syncShortcutLabel();
            return true;
        });
        window.add_controller(keyController);

        shortcutBtn.connect('clicked', () => {
            capturingShortcut = !capturingShortcut;
            syncShortcutLabel();
        });

        const resetShortcutBtn = new Gtk.Button({
            icon_name: 'edit-undo-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            tooltip_text: 'Reset to Super+I',
        });
        resetShortcutBtn.connect('clicked', () => {
            capturingShortcut = false;
            settings.set_strv('toggle-mascot-shortcut', ['<Super>i']);
            syncShortcutLabel();
        });

        shortcutBox.append(shortcutBtn);
        shortcutBox.append(resetShortcutBtn);
        shortcutRow.add_suffix(shortcutBox);
        voiceGroup.add(shortcutRow);

        addSwitchRow(
            voiceGroup,
            'wake-word-enabled',
            'Listen for wake word',
            'Keep the microphone listening in the background to open the voice assistant hands-free'
        );

        // Custom wake word entry
        if (typeof Adw.EntryRow === 'function') {
            const wakeRow = new Adw.EntryRow({
                title: 'Wake word (used after Hey / Hi / OK / Okay)',
            });
            wakeRow.set_text(settings.get_string('wake-word') || 'assistant');
            wakeRow.set_show_apply_button(true);
            wakeRow.connect('apply', () => {
                const cleaned = wakeRow.get_text().trim().toLowerCase() || 'assistant';
                wakeRow.set_text(cleaned);
                settings.set_string('wake-word', cleaned);
            });
            signalIds.push(settings.connect('changed::wake-word', () => {
                const cur = settings.get_string('wake-word') || 'assistant';
                if (wakeRow.get_text().trim().toLowerCase() !== cur)
                    wakeRow.set_text(cur);
            }));
            voiceGroup.add(wakeRow);
        } else {
            const wakeRow = new Adw.ActionRow({
                title: 'Wake word',
                subtitle: 'Word spoken after Hey, Hi, OK, or Okay',
            });
            const wakeEntry = new Gtk.Entry({
                valign: Gtk.Align.CENTER,
                text: settings.get_string('wake-word') || 'assistant',
            });
            wakeEntry.connect('activate', () => {
                const cleaned = wakeEntry.get_text().trim().toLowerCase() || 'assistant';
                wakeEntry.set_text(cleaned);
                settings.set_string('wake-word', cleaned);
            });
            wakeRow.add_suffix(wakeEntry);
            voiceGroup.add(wakeRow);
        }

        addSwitchRow(
            voiceGroup,
            'assistant-sounds-enabled',
            'Assistant sounds',
            'Play bloop sounds on expand/collapse and a soft chime when a voice command runs'
        );

        window.connect('close-request', () => {
            for (const id of signalIds)
                settings.disconnect(id);
            return false;
        });
    }
}
