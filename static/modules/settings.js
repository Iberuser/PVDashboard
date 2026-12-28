const RESTART_POLL_INTERVAL_MS = 1000;
const RESTART_TIMEOUT_MS = 60000;
const ORIENTATIONS_FIELD = 'pv.string_orientations';

// Nullable unit id fields show the profile default (key in SETTINGS_STATE.inverter_types) as placeholder
const UNIT_ID_DEFAULTS = {
    'inverter.unit_id': 'default_unit_id',
    'inverter.meter_unit_id': 'default_meter_unit_id',
};

// From this width on the settings open as a drawer instead of a tab (mobile breakpoint in style.css)
const settingsDrawerMedia = window.matchMedia('(min-width: 769px)');

// Rendered into the page by templates/index.html, see settings_state() in app.py
const settingsState = window.SETTINGS_STATE;

// The server-rendered settings form (templates/settings_panel.html), set by initializeSettingsForm()
let settingsForm;

// Handlers of the buttons with a data-action attribute: (button, resultElement) => void
const SETTINGS_ACTIONS = {
    'close': () => closeSettingsDrawer(),
    'restart': () => restartApplication(),
    'detect-inverter': detectInverter,
    'test-connection': testConnection,
    'apply-grid-counters': applyCurrentGridCounters,
};

// One-line summary shown in the collapsed section header
const SECTION_SUMMARIES = {
    inverter: () => {
        const typeLabel = settingsForm.elements['inverter.type'].selectedOptions[0].textContent;
        return `${typeLabel} · ${fieldValue('inverter.ip')}`;
    },
    pv: () => {
        const orientations = readOrientations();
        const enabledCount = orientations.filter(entry => entry.enabled).length;
        return t('settings.summary.pv', {enabled: enabledCount, total: orientations.length});
    },
    battery: () => {
        const capacity = Number(fieldValue('battery.capacity_kwh'));
        if (!(capacity > 0)) {
            return t('settings.summary.no_battery');
        }
        return t('settings.summary.battery', {
            capacity: `${formatFieldNumber(capacity)} kWh`,
            efficiency: `${formatFieldNumber(fieldValue('battery.roundtrip_efficiency'))} %`,
        });
    },
    grid: () => t('settings.summary.grid', {
        grid_out: `${formatFieldNumber(fieldValue('grid.out_offset_kwh'))} kWh`,
        grid_in: `${formatFieldNumber(fieldValue('grid.in_offset_kwh'))} kWh`,
    }),
    location: () => `${formatCoordinate(fieldValue('location.lat'), 'N', 'S')} · ` +
        `${formatCoordinate(fieldValue('location.lon'), 'E', 'W')}`,
    tariffs: () => t('settings.summary.tariffs', {
        import_price: `${formatFieldNumber(fieldValue('tariffs.import_price_per_kwh'))} ${CURRENCY_SYMBOL}/kWh`,
        export_price: `${formatFieldNumber(fieldValue('tariffs.export_price_per_kwh'))} ${CURRENCY_SYMBOL}/kWh`,
    }),
    locale: () => {
        const language_is_auto = fieldValue('locale.language') === 'auto';
        return t(`language.${UI_LANGUAGE}`) + (language_is_auto ? ` (${t('settings.locale.auto')})` : '');
    },
};

function fieldValue(name) {
    return settingsForm.elements[name].value.trim();
}

function formatFieldNumber(rawValue) {
    if (rawValue === '' || !Number.isFinite(Number(rawValue))) {
        return '–';
    }
    return formatNumber(rawValue, 4, 0);
}

function formatCoordinate(rawValue, positiveLetter, negativeLetter) {
    const value = Number(rawValue);
    if (rawValue === '' || !Number.isFinite(value)) {
        return '–';
    }
    return `${formatFieldNumber(Math.abs(value))}° ${value >= 0 ? positiveLetter : negativeLetter}`;
}

function selectedInverterType() {
    return settingsForm.elements['inverter.type'].value;
}

function isInverterTypeChanged() {
    return selectedInverterType() !== settingsState.running_inverter_type;
}

function isSettingsDrawerLayout() {
    return settingsDrawerMedia.matches;
}

function openSettingsDrawer() {
    document.getElementById('tab-settings').classList.add('open');
    document.querySelector('.settings-backdrop').classList.add('open');
}

function closeSettingsDrawer() {
    document.getElementById('tab-settings').classList.remove('open');
    document.querySelector('.settings-backdrop').classList.remove('open');
}

/**
 * Keeps the settings visible when the layout switches (e.g. when a phone is rotated):
 * - to the drawer layout while the settings tab is active: the monitoring tab is shown and the drawer opens,
 * - to the tab layout while the drawer is open: the drawer closes and the settings tab opens.
 */
function handleSettingsLayoutChange() {
    const panel = document.getElementById('tab-settings');
    if (isSettingsDrawerLayout() && panel.classList.contains('active')) {
        openTab(null, 'tab-live');
        openSettingsDrawer();
    } else if (!isSettingsDrawerLayout() && panel.classList.contains('open')) {
        closeSettingsDrawer();
        openTab(null, 'tab-settings');
    }
}

/**
 * Wires up the server-rendered settings form and fills everything that depends on the current values:
 * PV input rows, type-specific fields, summaries, warnings and the setup banner.
 * If required settings are missing, the section of the first missing field is opened.
 */
function initializeSettingsForm() {
    settingsForm = document.querySelector('#tab-settings .settings-form');

    settingsForm.addEventListener('submit', event => {
        event.preventDefault();
        saveSettings();
    });
    document.addEventListener('server-reachability', event => {
        const serverReachable = event.detail.serverReachable;
        settingsForm.querySelector('.settings-save').disabled = !serverReachable;
        settingsForm.querySelector('.settings-offline-notice').hidden = serverReachable;
    });
    settingsForm.elements['inverter.type'].addEventListener('change', () => updateInverterDependentFields());
    for (const eventName of ['input', 'change']) {
        settingsForm.addEventListener(eventName, refreshSettingsForm);
    }
    settingsForm.addEventListener('click', event => {
        const button = event.target.closest('[data-action]');
        if (!button) {
            return;
        }
        const result = button.parentElement.querySelector('.settings-extra-result');
        SETTINGS_ACTIONS[button.dataset.action](button, result);
    });

    settingsDrawerMedia.addEventListener('change', handleSettingsLayoutChange);
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            closeSettingsDrawer();
        }
    });

    updateInverterDependentFields(settingsState.orientation_rows);
    refreshSettingsForm();
    updateSetupBanner();
    if (settingsState.missing.length > 0) {
        openSectionOf(settingsState.missing[0]);
    }
}

function openSectionOf(fieldName) {
    const section = settingsForm.querySelector(`[data-field="${fieldName}"]`)?.closest('.settings-section');
    if (section) {
        section.open = true;
    }
}

function refreshSettingsForm() {
    settingsForm.querySelectorAll('.settings-orientation-row').forEach(row => {
        row.classList.toggle('is-disabled', !row.querySelector('[data-orientation="enabled"]').checked);
    });
    updateSummaries();
    updateSectionWarnings();
}

/**
 * Updates the summary line of every section header and marks empty required fields.
 * Sections with an empty required field show a "required fields missing" note instead of their summary.
 */
function updateSummaries() {
    for (const section of settingsForm.querySelectorAll('.settings-section')) {
        let missing = false;
        for (const row of section.querySelectorAll('.settings-field[data-required]')) {
            const isEmpty = fieldValue(row.dataset.field) === '';
            row.classList.toggle('is-missing', isEmpty);
            missing ||= isEmpty;
        }

        const summary = section.querySelector('.settings-section-summary');
        const summarize = SECTION_SUMMARIES[section.dataset.section];
        summary.classList.toggle('is-missing', missing);
        summary.textContent = missing ? t('settings.missing_required') : (summarize ? summarize() : '');
    }
}

/**
 * Labels of the checked PV inputs that have no column in the telemetry database yet, e.g. ['PV3'];
 * enabling them adds a column on the next restart.
 *
 * Special cases:
 * - Empty while another inverter type is selected (a type change starts fresh databases anyway).
 * - Empty without an existing telemetry table (fresh install, the table is created with all columns).
 */
function newColumnStrings() {
    const columns = settingsState.telemetry_columns;
    if (isInverterTypeChanged() || columns.length === 0) {
        return [];
    }

    const stringKeys = settingsState.inverter_types[selectedInverterType()].string_keys;
    return readOrientations()
        .map((entry, index) => ({entry, key: stringKeys[index]}))
        .filter(({entry, key}) => entry.enabled && !columns.includes(key))
        .map(({key}) => stringLabel(key));
}

/**
 * Returns the warning of a section for the current form state, or null:
 * - inverter: a different type is selected and data exists (databases get archived),
 * - pv: newly enabled inputs need a new database column.
 */
function sectionWarning(sectionKey) {
    if (sectionKey === 'inverter' && isInverterTypeChanged() && settingsState.database_has_data) {
        return t('settings.warning.inverter_change');
    }
    if (sectionKey === 'pv') {
        const labels = newColumnStrings();
        if (labels.length > 0) {
            return t('settings.warning.new_columns', {labels: labels.join(', ')});
        }
    }
    return null;
}

function updateSectionWarnings() {
    for (const section of settingsForm.querySelectorAll('.settings-section')) {
        const warning = sectionWarning(section.dataset.section);
        const note = section.querySelector('.settings-note');
        note.hidden = !warning;
        note.querySelector('span').textContent = warning ?? '';
    }
}

/**
 * Updates everything that depends on the selected inverter type: shows/hides type-specific fields, sets the
 * profile defaults as placeholders of the unit id fields and re-renders the PV input rows.
 * `orientations` defaults to the rows currently shown, so entered values survive a type switch.
 */
function updateInverterDependentFields(orientations = readOrientations()) {
    const selectedType = selectedInverterType();
    const typeInfo = settingsState.inverter_types[selectedType];

    settingsForm.querySelectorAll('[data-only-for-types]').forEach(row => {
        row.hidden = !row.dataset.onlyForTypes.split(',').includes(selectedType);
    });
    for (const [name, defaultKey] of Object.entries(UNIT_ID_DEFAULTS)) {
        const defaultValue = typeInfo[defaultKey];
        settingsForm.elements[name].placeholder =
            defaultValue == null ? '' : t('settings.default_placeholder', {value: defaultValue});
    }
    renderOrientationRows(typeInfo.string_keys, orientations);
}

/**
 * Renders one row per PV input (stringKeys, in input order) from the #settings-orientation-row template,
 * filled from `orientations` by position. Inputs beyond the given orientations get the default orientation
 * and start unchecked.
 */
function renderOrientationRows(stringKeys, orientations) {
    const template = document.getElementById('settings-orientation-row');
    const rows = stringKeys.map((stringKey, index) => {
        const entry = orientations[index] || {...settingsState.default_orientation, enabled: false};
        const label = stringLabel(stringKey);
        const row = template.content.firstElementChild.cloneNode(true);

        row.querySelector('.settings-orientation-name span').textContent = label;
        row.querySelector('[data-orientation="enabled"]').checked = entry.enabled;
        for (const [key, name] of [['tilt', t('settings.pv.tilt')], ['azimuth', t('settings.pv.azimuth')]]) {
            const input = row.querySelector(`[data-orientation="${key}"]`);
            input.value = entry[key];
            input.setAttribute('aria-label', `${label} ${name}`);
        }
        return row;
    });
    settingsForm.querySelector('.settings-orientation-rows').replaceChildren(...rows);
}

function readOrientations() {
    return [...settingsForm.querySelectorAll('.settings-orientation-row')].map(row => ({
        tilt: row.querySelector('[data-orientation="tilt"]').value,
        azimuth: row.querySelector('[data-orientation="azimuth"]').value,
        enabled: row.querySelector('[data-orientation="enabled"]').checked,
    }));
}

/**
 * Collects all named form controls ('section.field') plus the PV input rows into the nested
 * {section: {field: value}} structure expected by the backend. Values are sent as raw strings;
 * the backend converts and validates them.
 */
function collectSettings() {
    const collected = {};
    for (const element of settingsForm.elements) {
        if (!element.name) {
            continue;
        }
        const [sectionKey, fieldKey] = element.name.split('.');
        collected[sectionKey] ??= {};
        collected[sectionKey][fieldKey] = element.value;
    }
    const [sectionKey, fieldKey] = ORIENTATIONS_FIELD.split('.');
    collected[sectionKey] = {...collected[sectionKey], [fieldKey]: readOrientations()};
    return collected;
}

function showFieldErrors(errors) {
    settingsForm.querySelectorAll('.settings-field').forEach(row => {
        const message = errors[row.dataset.field] || '';
        row.querySelector('.settings-error').textContent = message;
        row.classList.toggle('has-error', Boolean(message));
    });
    const firstError = Object.keys(errors)[0];
    if (firstError) {
        openSectionOf(firstError);
    }
}

/**
 * Lists the missing required fields (as last saved) in the banner. Without missing fields the banner is left
 * untouched, so it keeps the server-rendered restart notice, if any.
 */
function updateSetupBanner() {
    if (settingsState.missing.length === 0) {
        return;
    }
    const labels = settingsState.missing.map(name =>
        settingsForm.querySelector(`[data-field="${name}"]`)?.dataset.label ?? name);
    const banner = settingsForm.querySelector('.settings-banner');
    banner.className = 'settings-banner settings-banner-setup';
    banner.hidden = false;
    banner.replaceChildren(
        Object.assign(document.createElement('strong'), {textContent: t('settings.setup_required')}),
        t('settings.setup_fill', {fields: labels.join(', ')}),
    );
}

async function postJson(url, body) {
    const response = await fetch(url, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
    });
    return {status: response.status, data: await response.json()};
}

/**
 * Posts the form to the backend.
 *
 * Special cases:
 * - 400: field errors are shown, nothing is saved.
 * - 409: the inverter type change needs confirmation; after confirming the request is repeated.
 * - While required fields are still missing, nothing restarts or reloads; the setup banner is updated.
 * - If the backend reports a pending restart (setup completed or restart-bound values changed), the app
 *   restarts; otherwise the page reloads so the dashboard uses the new values.
 */
async function saveSettings(confirmInverterChange = false) {
    const status = settingsForm.querySelector('.settings-status');
    status.textContent = t('settings.saving');

    let response;
    try {
        response = await postJson('/api/settings', {
            settings: collectSettings(),
            confirm_inverter_change: confirmInverterChange,
        });
    } catch (error) {
        console.error('Settings save error:', error);
        status.textContent = t('settings.save_failed');
        return;
    }

    const {status: httpStatus, data} = response;
    if (httpStatus === 400) {
        showFieldErrors(data.errors || {});
        status.textContent = t('settings.check_input');
        return;
    }

    if (httpStatus === 409) {
        status.textContent = '';
        const confirmed = confirm(t('settings.confirm_inverter_change'));
        if (confirmed) {
            saveSettings(true);
        }
        return;
    }

    showFieldErrors({});
    settingsState.missing = data.missing;
    if (data.missing.length > 0) {
        updateSetupBanner();
        status.textContent = t('settings.saved_missing');
        return;
    }
    if (data.restart_required) {
        restartApplication();
        return;
    }
    status.textContent = t('settings.saved');
    location.reload();
}

/**
 * Triggers a backend restart, shows the progress in the banner and reloads the page as soon as the backend
 * answers again. Gives up with a message after RESTART_TIMEOUT_MS.
 */
function restartApplication() {
    const banner = settingsForm.querySelector('.settings-banner');
    banner.hidden = false;
    banner.className = 'settings-banner settings-banner-restart';
    banner.textContent = t('settings.restarting');

    const startedAt = Date.now();
    const waitForBackend = () => {
        if (Date.now() - startedAt > RESTART_TIMEOUT_MS) {
            banner.textContent = t('settings.restart_slow');
            return;
        }
        fetch('/api/settings', {cache: 'no-store'})
            .then(response => {
                if (!response.ok) {
                    throw new Error('not ready');
                }
                location.reload();
            })
            .catch(() => setTimeout(waitForBackend, RESTART_POLL_INTERVAL_MS));
    };

    fetch('/api/restart', {method: 'POST'})
        .catch(error => console.warn('Restart request error:', error))
        // Give the old process time to exit before polling, otherwise it may still answer
        .finally(() => setTimeout(waitForBackend, RESTART_POLL_INTERVAL_MS * 3));
}

async function testConnection(button, result) {
    button.disabled = true;
    result.className = 'settings-extra-result';
    result.textContent = t('settings.testing');

    try {
        const {data} = await postJson('/api/settings/test-connection', {inverter: collectSettings().inverter});
        if (data.errors) {
            showFieldErrors(data.errors);
            result.textContent = t('settings.check_input');
            return;
        }
        result.classList.add(data.ok ? 'is-ok' : 'is-failed');
        result.textContent = data.message;
    } catch (error) {
        result.classList.add('is-failed');
        result.textContent = t('settings.test_failed', {error});
    } finally {
        button.disabled = false;
    }
}

/**
 * Scans the local network for an inverter of the selected type in its default configuration and fills IP, port
 * and unit ids of the first match. Nothing is saved; a meter unit id of null leaves the field empty (profile default).
 */
async function detectInverter(button, result) {
    button.disabled = true;
    result.className = 'settings-extra-result';
    result.textContent = t('settings.searching');

    try {
        const {data} = await postJson('/api/settings/detect-inverter', {type: selectedInverterType()});
        if (data.errors) {
            showFieldErrors(data.errors);
            result.textContent = t('settings.check_input');
            return;
        }
        if (!data.ok) {
            result.classList.add('is-failed');
            result.textContent = data.message;
            return;
        }

        for (const fieldKey of ['ip', 'port', 'unit_id', 'meter_unit_id']) {
            settingsForm.elements[`inverter.${fieldKey}`].value = data.inverter[fieldKey] ?? '';
        }
        refreshSettingsForm();

        result.classList.add('is-ok');
        result.textContent = t('settings.detected', {message: data.message, ip: data.inverter.ip});
    } catch (error) {
        result.classList.add('is-failed');
        result.textContent = t('settings.search_failed', {error});
    } finally {
        button.disabled = false;
    }
}

async function applyCurrentGridCounters(button, result) {
    result.className = 'settings-extra-result';

    try {
        const response = await fetch('/api/settings/grid-counters');
        const data = await response.json();
        if (!response.ok) {
            result.classList.add('is-failed');
            result.textContent = data.error;
            return;
        }

        const confirmed = confirm(t('settings.confirm_grid_counters', {
            timestamp: data.timestamp,
            grid_out: `${formatFieldNumber(data.grid_out_kwh)} kWh`,
            grid_in: `${formatFieldNumber(data.grid_in_kwh)} kWh`,
        }));
        if (!confirmed) {
            return;
        }
        settingsForm.elements['grid.out_offset_kwh'].value = data.grid_out_kwh;
        settingsForm.elements['grid.in_offset_kwh'].value = data.grid_in_kwh;
        refreshSettingsForm();
        result.classList.add('is-ok');
        result.textContent = t('settings.applied');
    } catch (error) {
        result.classList.add('is-failed');
        result.textContent = t('settings.error', {error});
    }
}
