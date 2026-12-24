import Adw from 'gi://Adw';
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
            'Choose the shape of the cursor-following mascot on the Date & Time view',
            MASCOT_SHAPES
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
            description: 'Configure hands-free activation for the notch voice assistant.',
        });
        voicePage.add(voiceGroup);

        addSwitchRow(
            voiceGroup,
            'wake-word-enabled',
            'Listen for "Hey Assistant"',
            'Keep the microphone listening in the background for "Hey/Hi/OK Assistant" to open the voice assistant hands-free'
        );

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
