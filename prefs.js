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

        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'preferences-desktop-display-symbolic',
        });
        window.add(page);

        const appearanceGroup = new Adw.PreferencesGroup({
            title: 'Appearance',
            description: 'Customize the visual material and glass effect of the notch.',
        });
        page.add(appearanceGroup);

        const themeModel = Gtk.StringList.new(THEMES.map(t => t.label));
        const themeRow = new Adw.ComboRow({
            title: 'Notch theme',
            subtitle: 'Choose between solid black, dark frosted glass, or refractive liquid glass',
            model: themeModel,
        });

        const syncComboFromSettings = () => {
            const current = settings.get_string('notch-theme');
            const idx = Math.max(0, THEMES.findIndex(t => t.id === current));
            if (themeRow.selected !== idx)
                themeRow.selected = idx;
        };

        syncComboFromSettings();

        themeRow.connect('notify::selected', () => {
            const chosen = THEMES[themeRow.selected];
            if (chosen && settings.get_string('notch-theme') !== chosen.id)
                settings.set_string('notch-theme', chosen.id);
        });

        const themeChangedId = settings.connect('changed::notch-theme', syncComboFromSettings);
        appearanceGroup.add(themeRow);

        const shapeModel = Gtk.StringList.new(SHAPES.map(s => s.label));
        const shapeRow = new Adw.ComboRow({
            title: 'Notch shape',
            subtitle: 'Choose between a MacOS-style top notch or a floating pill shape',
            model: shapeModel,
        });

        const syncShapeFromSettings = () => {
            const current = settings.get_string('notch-shape');
            const idx = Math.max(0, SHAPES.findIndex(s => s.id === current));
            if (shapeRow.selected !== idx)
                shapeRow.selected = idx;
        };

        syncShapeFromSettings();

        shapeRow.connect('notify::selected', () => {
            const chosen = SHAPES[shapeRow.selected];
            if (chosen && settings.get_string('notch-shape') !== chosen.id)
                settings.set_string('notch-shape', chosen.id);
        });

        const shapeChangedId = settings.connect('changed::notch-shape', syncShapeFromSettings);
        appearanceGroup.add(shapeRow);

        const widthModel = Gtk.StringList.new(IDLE_WIDTHS.map(w => w.label));
        const widthRow = new Adw.ComboRow({
            title: 'Idle notch width',
            subtitle: 'Adjust the width of the compact idling notch',
            model: widthModel,
        });

        const syncWidthFromSettings = () => {
            const current = settings.get_string('idle-width');
            const idx = Math.max(0, IDLE_WIDTHS.findIndex(w => w.id === current));
            if (widthRow.selected !== idx)
                widthRow.selected = idx;
        };

        syncWidthFromSettings();

        widthRow.connect('notify::selected', () => {
            const chosen = IDLE_WIDTHS[widthRow.selected];
            if (chosen && settings.get_string('idle-width') !== chosen.id)
                settings.set_string('idle-width', chosen.id);
        });

        const widthChangedId = settings.connect('changed::idle-width', syncWidthFromSettings);
        appearanceGroup.add(widthRow);

        const mascotModel = Gtk.StringList.new(MASCOT_SHAPES.map(m => m.label));
        const mascotRow = new Adw.ComboRow({
            title: 'Mascot shape',
            subtitle: 'Choose the shape of the cursor-following mascot on the Date & Time view',
            model: mascotModel,
        });

        const syncMascotFromSettings = () => {
            const current = settings.get_string('mascot-shape');
            const idx = Math.max(0, MASCOT_SHAPES.findIndex(m => m.id === current));
            if (mascotRow.selected !== idx)
                mascotRow.selected = idx;
        };

        syncMascotFromSettings();

        mascotRow.connect('notify::selected', () => {
            const chosen = MASCOT_SHAPES[mascotRow.selected];
            if (chosen && settings.get_string('mascot-shape') !== chosen.id)
                settings.set_string('mascot-shape', chosen.id);
        });

        const mascotChangedId = settings.connect('changed::mascot-shape', syncMascotFromSettings);
        appearanceGroup.add(mascotRow);

        window.connect('close-request', () => {
            settings.disconnect(themeChangedId);
            settings.disconnect(shapeChangedId);
            settings.disconnect(widthChangedId);
            settings.disconnect(mascotChangedId);
            return false;
        });

        const displayGroup = new Adw.PreferencesGroup({
            title: 'Display',
            description: 'Choose which displays show the Linotch notch.',
        });
        page.add(displayGroup);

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
        page.add(clockGroup);

        addSwitchRow(
            clockGroup,
            'use-12-hour-time',
            'Use 12-hour time',
            'Display the clock in 12-hour (AM/PM) format instead of 24-hour format'
        );

        const voiceGroup = new Adw.PreferencesGroup({
            title: 'Voice Assistant',
            description: 'Configure hands-free activation for the notch voice assistant.',
        });
        page.add(voiceGroup);

        addSwitchRow(
            voiceGroup,
            'wake-word-enabled',
            'Listen for "Hey Assistant"',
            'Keep the microphone listening in the background for "Hey/Hi/OK Assistant" to open the voice assistant hands-free'
        );
    }
}
