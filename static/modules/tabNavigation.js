let loadedCharts = {verlauf: false, hourly: false};

const PV_STRING_COLORS = ['#ffd100', '#ffb325', '#fff38a', '#c9a300'];

/**
 * Display name of a PV string key, e.g. 'pv3_power' → 'PV3'. Falls back to the key itself.
 */
function stringLabel(stringKey) {
    const match = /^pv(\d+)_/.exec(stringKey);
    return match ? 'PV' + match[1] : stringKey;
}

/**
 * Builds a vertical red-yellow-green gradient for the battery SOC series.
 *
 * Special cases:
 * - Returns a plain green rgba color if the '%' scale has no finite pixel
 *   positions yet (e.g. before the first layout pass).
 *
 * @param {uPlot} plot   uPlot instance providing the canvas context and scales.
 * @param {number} alpha Opacity (0..1) applied to all gradient stops.
 * @returns {CanvasGradient|string} Gradient or fallback color string.
 */
function socGradient(plot, alpha) {
    const zeroPercentY = plot.valToPos(0, '%', true);
    const fullPercentY = plot.valToPos(100, '%', true);

    if (!isFinite(zeroPercentY) || !isFinite(fullPercentY)) {
        return `rgba(17,221,0,${alpha})`;
    }

    const gradient = plot.ctx.createLinearGradient(0, zeroPercentY, 0, fullPercentY);
    gradient.addColorStop(0.1, `rgba(220,38,38,${alpha})`);
    gradient.addColorStop(0.4, `rgba(250,204,21,${alpha})`);
    gradient.addColorStop(0.8, `rgba(17,221,0,${alpha})`);
    return gradient;
}

/**
 * Formats a watt value for the legend, optionally appending a direction hint.
 *
 * Special cases:
 * - null/undefined values render as '--'.
 * - Zero values never get a hint.
 *
 * @param {?number} value        Power in watts.
 * @param {string} positiveHint  Suffix for values > 0 (empty string for none).
 * @param {string} negativeHint  Suffix for values < 0 (empty string for none).
 * @returns {string} Legend text.
 */
function formatWatt(value, positiveHint = '', negativeHint = '') {
    if (value == null) {
        return '--';
    }

    let hint = '';
    if (value > 0 && positiveHint) {
        hint = ` (${positiveHint})`;
    } else if (value < 0 && negativeHint) {
        hint = ` (${negativeHint})`;
    }
    return formatUnit(value, 'W') + hint;
}

/**
 * Creates a line series definition on the watt scale.
 *
 * @param {string} label Legend label.
 * @param {string} color Stroke color.
 * @returns {object} uPlot series options.
 */
function powerSeries(label, color) {
    return {
        label,
        stroke: color,
        scale: 'W',
        width: 1,
        value: (plot, value) => formatWatt(value)
    };
}

/**
 * Builds the uPlot options for the telemetry (Verlauf) line chart.
 *
 * Series order must match the data layout produced by loadTelemetryChart:
 * time, PV (one combined or one per string), load, battery, grid, SOC.
 *
 * Special cases:
 * - If pvStrings is null, a single combined 'PV' series is emitted.
 * - The battery power series is hidden by default.
 * - The watt scale is padded by 3 % of its span (100 W if the span is 0).
 *
 * @param {HTMLElement} container  Chart container used for the initial width (fallback 800 px).
 * @param {?string[]} pvStrings    PV string column names to plot separately, or null.
 * @returns {object} uPlot options.
 */
function telemetryOpts(container, pvStrings) {
    const pvSeries = pvStrings
        ? pvStrings.map((stringName, index) =>
            powerSeries(stringLabel(stringName), PV_STRING_COLORS[index % PV_STRING_COLORS.length]))
        : [powerSeries(t('kpi.pv'), '#ffd100')];

    return {
        width: container.clientWidth || 800,
        height: 300,
        cursor: {
            drag: {x: true, y: false},
            points: {size: 6}
        },
        plugins: [touchZoomPlugin()],
        scales: {
            x: {time: true},
            W: {
                auto: true,
                range: (plot, min, max) => {
                    const padding = (max - min) * 0.03 || 100;
                    return [min - padding, max + padding];
                }
            },
            '%': {range: [0, 100]}
        },
        axes: [
            {
                ...UPLOT_AXIS,
                values: [
                    [86400, DAY_MONTH_TEMPLATE, null, null, null, null, null, null, 1],
                    [3600, '{HH}:{mm}', `\n${DAY_MONTH_TEMPLATE}`, null, `\n${DAY_MONTH_TEMPLATE}`, null, null, null, 1],
                    [60, '{HH}:{mm}', `\n${DAY_MONTH_TEMPLATE}`, null, `\n${DAY_MONTH_TEMPLATE}`, null, null, null, 1],
                    [1, '{HH}:{mm}:{ss}', `\n${DAY_MONTH_TEMPLATE}`, null, `\n${DAY_MONTH_TEMPLATE} {HH}:{mm}`, null,
                        '\n{HH}:{mm}', null, 1]
                ]
            },
            labeledAxis(t('axis.watt'), {scale: 'W'}),
            labeledAxis(t('series.battery_pct'), {scale: '%', side: 1, grid: {show: false}, size: 35})
        ],
        series: [
            {label: t('series.time'), value: legendTime},
            ...pvSeries,
            powerSeries(t('series.consumption'), '#c94545'),
            {
                ...powerSeries(t('series.battery'), '#00aaff'),
                show: false,
                value: (plot, value) => formatWatt(value, t('hint.discharging'), t('hint.charging'))
            },
            {
                ...powerSeries(t('series.grid'), '#aa00ff'),
                value: (plot, value) => formatWatt(value, t('hint.feeding_in'), t('hint.drawing'))
            },
            {
                label: t('series.battery_pct'),
                scale: '%',
                width: 1.5,
                stroke: plot => socGradient(plot, 1),
                fill: plot => socGradient(plot, 0.1),
                value: (plot, value) => formatUnit(value, '%', 1, 0)
            }
        ]
    };
}

/**
 * Loads telemetry data and renders the Verlauf chart with its toolbar
 * (range presets, PV split/merge toggle, 1-day/all-time toggle).
 *
 * Special cases:
 * - The PV merge preference is persisted in localStorage ('mergePv', default merged).
 * - PV strings are only split if the backend reports more than one string.
 * - Toggling PV mode rebuilds the chart but keeps the current x zoom.
 * - Empty/failed responses show a message; the toolbar stays usable.
 * - The range button is disabled while a request is in flight.
 */
function loadTelemetryChart() {
    const chartDiv = document.getElementById('chart-verlauf');
    let mergePv = localStorage.getItem('mergePv') !== 'false';
    let allTime = false;
    let rawData = null;
    let plotData = null;
    let chart = null;
    let resizeObserver = null;

    const toolbar = document.createElement('div');
    toolbar.className = 'chart-toolbar';

    const rangeButton = document.createElement('button');
    rangeButton.textContent = t('toolbar.all_time');

    const pvButton = document.createElement('button');
    pvButton.textContent = mergePv ? t('toolbar.pv_split') : t('toolbar.pv_merged');

    addRangePresets(toolbar, () => chart, [
        {label: '3h', range: (low, high) => [high - 3 * 3600, high]},
        {label: '15h', range: (low, high) => [high - 15 * 3600, high]},
        {label: t('toolbar.reset'), range: (low, high) => [low, high]}
    ]);
    toolbar.append(pvButton, rangeButton);

    const activePvStrings = () => {
        if (mergePv || !(rawData.pv_strings?.length > 1)) {
            return null;
        }
        return rawData.pv_strings;
    };

    const toPlotData = () => {
        const pvStrings = activePvStrings();
        const timestamps = rawData.t.map(text => new Date(text.replace(' ', 'T')).getTime() / 1000);
        const pvColumns = pvStrings
            ? pvStrings.map(stringName => rawData[stringName])
            : [rawData.pv_input_power];

        return [
            timestamps,
            ...pvColumns,
            rawData.load_combined_power,
            rawData.battery_power,
            rawData.meter_power,
            rawData.battery_soc
        ];
    };

    const destroyChart = () => {
        if (resizeObserver) {
            resizeObserver.disconnect();
        }
        if (chart) {
            chart.destroy();
        }
        chart = null;
    };

    const build = keepZoom => {
        const xRange = keepZoom && chart ? [chart.scales.x.min, chart.scales.x.max] : null;

        destroyChart();
        chart = new uPlot(telemetryOpts(chartDiv, activePvStrings()), plotData, chartDiv);
        resizeObserver = fitToContainer(chart, chartDiv);

        if (xRange) {
            chart.setScale('x', {min: xRange[0], max: xRange[1]});
        }
        chartDiv.appendChild(toolbar);
    };

    const load = () => {
        rangeButton.disabled = true;

        fetch('/api/data/telemetry' + (allTime ? '?range=all' : ''))
            .then(response => response.json())
            .then(data => {
                if (!data || !data.t || data.t.length === 0) {
                    destroyChart();
                    chartDiv.innerText = t('message.no_data_db');
                    chartDiv.appendChild(toolbar);
                    return;
                }

                rawData = data;
                plotData = toPlotData();
                chartDiv.innerHTML = '';
                build(false);
                loadedCharts.verlauf = true;
            })
            .catch(error => console.error("Telemetry fetch error:", error))
            .finally(() => {
                rangeButton.disabled = false;
            });
    };

    pvButton.onclick = () => {
        mergePv = !mergePv;
        localStorage.setItem('mergePv', mergePv);
        pvButton.textContent = mergePv ? t('toolbar.pv_split') : t('toolbar.pv_merged');

        if (!rawData) {
            return;
        }
        plotData = toPlotData();
        build(true);
    };

    rangeButton.onclick = () => {
        allTime = !allTime;
        rangeButton.textContent = allTime ? t('toolbar.one_day') : t('toolbar.all_time');
        load();
    };

    load();
}


const hourlyColumnDefs = {
    pv_total_power: {name: t('kpi.pv'), color: '#ffd100', group: 'main'},
    total_charging_capacity: {name: t('series.battery_charge'), color: '#11dd00', group: 'main'},
    total_discharge_power: {name: t('series.battery_discharge'), color: '#00942c', group: 'main'},
    total_power_of_feeder_network: {name: t('series.feed_in'), color: '#aa00ff', group: 'main'},
    total_power_taken: {name: t('series.grid_import'), color: '#6c019e', group: 'main'},
    total_power_output: {name: t('series.total_output'), color: '#c502ab', group: 'second'},
    total_power_enter: {name: t('series.system_consumption'), color: '#0589f5', group: 'main'},
    total_power_load: {name: t('series.consumption'), color: '#c94545', group: 'main'},
};

/**
 * Loads hourly energy data and renders it as grouped, stacked bar chart.
 *
 * Each hour gets one bar per group; within a group, positive values stack
 * upwards and negative values stack downwards from zero.
 *
 * Special cases:
 * - Unknown columns get a grey default definition in group 'main'.
 * - Missing values count as 0.
 * - Hidden series (legend toggle) are skipped when drawing, but the y range
 *   is computed once from all series (+5 % headroom) and does not change.
 * - Empty responses show a message instead of a chart.
 */
function loadHourlyChart() {
    const chartDiv = document.getElementById('chart-hourly');

    fetch('/api/data/hourly')
        .then(response => response.json())
        .then(data => {
            if (!data || !data.hours || data.hours.length === 0) {
                chartDiv.innerText = t('message.no_data');
                return;
            }

            const columnDefs = data.columns.map(column =>
                hourlyColumnDefs[column] || {name: column, color: '#aaaaaa', group: 'main'});
            const groups = [...new Set(columnDefs.map(definition => definition.group))];
            const hourIndices = data.hours.map((hour, index) => index);

            let maxPositive = 0;
            let minNegative = 0;
            for (let hourIndex = 0; hourIndex < hourIndices.length; hourIndex++) {
                for (const group of groups) {
                    let positiveSum = 0;
                    let negativeSum = 0;
                    data.columns.forEach((column, seriesIndex) => {
                        if (columnDefs[seriesIndex].group !== group) {
                            return;
                        }
                        const value = data[column][hourIndex] || 0;
                        if (value >= 0) {
                            positiveSum += value;
                        } else {
                            negativeSum += value;
                        }
                    });
                    maxPositive = Math.max(maxPositive, positiveSum);
                    minNegative = Math.min(minNegative, negativeSum);
                }
            }

            const drawBars = plot => {
                const context = plot.ctx;
                const {left, top, width, height} = plot.bbox;

                context.save();
                context.beginPath();
                context.rect(left, top, width, height);
                context.clip();

                // 80 % of the hour slot is used for bars, the rest is spacing
                const slotWidth = (plot.valToPos(1, 'x', true) - plot.valToPos(0, 'x', true)) * 0.8;
                const barWidth = slotWidth / groups.length;
                const zeroY = plot.valToPos(0, 'y', true);

                for (let hourIndex = 0; hourIndex < hourIndices.length; hourIndex++) {
                    const slotStart = plot.valToPos(hourIndex, 'x', true) - slotWidth / 2;

                    groups.forEach((group, groupIndex) => {
                        let positiveSum = 0;
                        let negativeSum = 0;

                        data.columns.forEach((column, seriesIndex) => {
                            if (columnDefs[seriesIndex].group !== group || !plot.series[seriesIndex + 1].show) {
                                return;
                            }
                            const value = data[column][hourIndex] || 0;
                            const base = value >= 0 ? positiveSum : negativeSum;
                            const startY = plot.valToPos(base, 'y', true);
                            const endY = plot.valToPos(base + value, 'y', true);

                            context.fillStyle = columnDefs[seriesIndex].color;
                            context.fillRect(
                                slotStart + groupIndex * barWidth,
                                Math.min(startY, endY),
                                barWidth,
                                Math.abs(endY - startY)
                            );

                            if (value >= 0) {
                                positiveSum += value;
                            } else {
                                negativeSum += value;
                            }
                        });
                    });
                }

                context.strokeStyle = '#ffffff';
                context.lineWidth = 1.5 * devicePixelRatio;
                context.beginPath();
                context.moveTo(left, zeroY);
                context.lineTo(left + width, zeroY);
                context.stroke();
                context.restore();
            };

            const formatKwh = (plot, value) => formatUnit(value, 'kWh', 2);
            const opts = {
                width: chartDiv.clientWidth || 800,
                height: 300,
                cursor: {
                    drag: {x: false, y: false},
                    points: {show: false}
                },
                scales: {
                    x: {time: false, range: [-0.5, hourIndices.length - 0.5]},
                    y: {range: [minNegative * 1.05, maxPositive * 1.05]}
                },
                axes: [
                    {
                        ...UPLOT_AXIS,
                        splits: () => hourIndices,
                        rotate: -90,
                        size: 30,
                        values: (plot, ticks) => ticks.map(tick => data.hours[tick]?.slice(0, 2) ?? '')
                    },
                    labeledAxis('kWh')
                ],
                series: [
                    {
                        label: t('series.hour'),
                        value: (plot, value) => value == null ? '--' : data.hours[value]
                    },
                    ...columnDefs.map(definition => ({
                        label: definition.name,
                        stroke: definition.color,
                        fill: definition.color,
                        paths: () => null,
                        points: {show: false},
                        value: formatKwh
                    }))
                ],
                hooks: {draw: [drawBars]}
            };

            chartDiv.innerHTML = '';
            const chart = new uPlot(opts, [hourIndices, ...data.columns.map(column => data[column])], chartDiv);
            fitToContainer(chart, chartDiv);
            loadedCharts.hourly = true;
        })
        .catch(error => console.error("Hourly fetch error:", error));
}


/**
 * Opens or closes the "more" dropdown menu (only visible on small screens).
 * Clicking anywhere outside the dropdown closes it again.
 */
function toggleTabMenu(evt) {
    evt.stopPropagation();
    const menu = document.getElementById('tab-menu');
    const isOpen = menu.classList.toggle('open');
    document.getElementById('tab-more').setAttribute('aria-expanded', isOpen);
}

document.addEventListener('click', event => {
    const menu = document.getElementById('tab-menu');
    if (!menu || event.target.closest('.tab-dropdown')) {
        return;
    }
    menu.classList.remove('open');
    document.getElementById('tab-more').setAttribute('aria-expanded', 'false');
});

/**
 * Activates the given tab and lazily loads its chart on first visit.
 *
 * Special cases:
 * - All buttons with a matching data-tab are marked active, since secondary
 *   tabs exist both in the tab row and in the mobile "more" menu.
 * - If a menu tab is active, the "more" button is marked active and shows that
 *   tab's name; otherwise it falls back to "more".
 * - The dropdown menu is closed after every tab change.
 * - The telemetry chart is created on the next animation frame so the tab
 *   is visible and has a measurable width.
 * - Charts already loaded are not reloaded.
 * - On large screens the settings open as a drawer above the current tab instead (see settings.js).
 *
 * @param {?Event} evt   Click event of the tab button (unused, may be null).
 * @param {string} tabId Id of the tab content element to show.
 */
function openTab(evt, tabId) {
    if (tabId === 'tab-settings' && isSettingsDrawerLayout()) {
        openSettingsDrawer();
        return;
    }

    document.querySelectorAll('.tab-content').forEach(element => element.classList.remove('active'));
    document.querySelectorAll('.tab-btn').forEach(element => {
        element.classList.toggle('active', element.dataset.tab === tabId);
    });

    document.getElementById(tabId).classList.add('active');

    const menuButton = document.querySelector(`#tab-menu [data-tab="${tabId}"]`);
    document.getElementById('tab-more').classList.toggle('active', Boolean(menuButton));
    document.getElementById('tab-more-label').textContent = menuButton ? menuButton.textContent.trim() : t('tab.more');
    document.getElementById('tab-menu').classList.remove('open');
    document.getElementById('tab-more').setAttribute('aria-expanded', 'false');

    if (tabId === 'tab-verlauf' && !loadedCharts.verlauf) {
        requestAnimationFrame(() => {
            loadTelemetryChart();
        });
    } else if (tabId === 'tab-hourly' && !loadedCharts.hourly) {
        loadHourlyChart();
    }
}
