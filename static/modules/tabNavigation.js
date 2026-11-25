let loadedCharts = { verlauf: false, hourly: false };

function socGradient(u, alpha) {
    const y0 = u.valToPos(0, '%', true);
    const y1 = u.valToPos(100, '%', true);
    if (!isFinite(y0) || !isFinite(y1)) return `rgba(17,221,0,${alpha})`;
    const g = u.ctx.createLinearGradient(0, y0, 0, y1);
    g.addColorStop(0.1, `rgba(220,38,38,${alpha})`);
    g.addColorStop(0.4, `rgba(250,204,21,${alpha})`);
    g.addColorStop(0.8, `rgba(17,221,0,${alpha})`);
    return g;
}

const PV_STRING_COLORS = ['#ffd100', '#ffb325', '#fff38a', '#c9a300'];

function telemetryOpts(container, scatter, pvStrings) {
    const watt = (u, v) => v == null ? '--' : v + ' W';
    const powerSeries = (label, color) => scatter
        ? { label, stroke: color, scale: 'W', value: watt, paths: () => null, points: { show: true, size: 3, width: 0, fill: color } }
        : { label, stroke: color, scale: 'W', value: watt, width: 1 };
    return {
        width: container.clientWidth || 800,
        height: 300,
        cursor: { drag: { x: true, y: false }, points: { size: 6 } },
        plugins: [touchZoomPlugin()],
        scales: {
            x: { time: true },
            W: { auto: true, range: (u, min, max) => { const p = (max - min) * 0.03 || 100; return [min - p, max + p]; } },
            '%': { range: [0, 100] }
        },
        axes: [
            {
                ...UPLOT_AXIS,
                values: [
                    [86400, '{DD}.{MM}', null, null, null, null, null, null, 1],
                    [3600, '{HH}:{mm}', '\n{DD}.{MM}', null, '\n{DD}.{MM}', null, null, null, 1],
                    [60, '{HH}:{mm}', '\n{DD}.{MM}', null, '\n{DD}.{MM}', null, null, null, 1],
                    [1, '{HH}:{mm}:{ss}', '\n{DD}.{MM}', null, '\n{DD}.{MM} {HH}:{mm}', null, '\n{HH}:{mm}', null, 1]
                ]
            },
            labeledAxis('Watt', { scale: 'W' }),
            labeledAxis('Akku %', { scale: '%', side: 1, grid: { show: false }, size: 35 })
        ],
        series: [
            { label: 'Zeit', value: legendTime },
            ...(pvStrings
                ? pvStrings.map((k, i) => powerSeries('PV' + (i + 1), PV_STRING_COLORS[i % PV_STRING_COLORS.length]))
                : [powerSeries('PV', '#ffd100')]),
            powerSeries('Verbrauch', '#c94545'),
            { ...powerSeries('Akku', '#00aaff'), show: false, value: (u, v) => v == null ? '--' : v + ' W' + (v > 0 ? ' (entlädt)' : v < 0 ? ' (lädt)' : '') },
            { ...powerSeries('Netz', '#aa00ff'), value: (u, v) => v == null ? '--' : v + ' W' + (v > 0 ? ' (speist ein)' : v < 0 ? ' (bezieht)' : '') },
            {
                label: 'Akku %', scale: '%', width: 1.5,
                stroke: u => socGradient(u, 1),
                fill: u => socGradient(u, 0.1),
                value: (u, v) => v == null ? '--' : v + ' %'
            }
        ]
    };
}

function loadTelemetryChart() {
    const chartDiv = document.getElementById('chart-verlauf');
    let scatter = false;
    let mergePv = localStorage.getItem('mergePv') !== 'false';
    let rawData = null;
    let allTime = false;
    let plotData = null;
    let chart = null;
    let observer = null;

    const toolbar = document.createElement('div');
    toolbar.className = 'chart-toolbar';
    const modeBtn = document.createElement('button');
    modeBtn.textContent = 'Scatter';
    const rangeBtn = document.createElement('button');
    rangeBtn.textContent = 'Gesamt';
    const pvBtn = document.createElement('button');
    pvBtn.textContent = mergePv ? 'PV einzeln' : 'PV gesamt';
    addRangePresets(toolbar, () => chart, [
        { label: '3h', range: (lo, hi) => [hi - 3*3600, hi] },
        { label: '15h', range: (lo, hi) => [hi - 15*3600, hi] },
        { label: 'Reset', range: (lo, hi) => [lo, hi] }
    ]);
    toolbar.append(pvBtn, rangeBtn);

    const pvStrings = () => !mergePv && rawData.pv_strings?.length > 1 ? rawData.pv_strings : null;
    const toPlotData = () => [
        rawData.t.map(s => new Date(s.replace(' ', 'T')).getTime() / 1000),
        ...(pvStrings() ? pvStrings().map(k => rawData[k]) : [rawData.pv_input_power]),
        rawData.load_combined_power,
        rawData.battery_power,
        rawData.meter_power,
        rawData.battery_soc
    ];

    const build = keepZoom => {
        const xRange = keepZoom && chart ? [chart.scales.x.min, chart.scales.x.max] : null;
        if (observer) observer.disconnect();
        if (chart) chart.destroy();
        chart = new uPlot(telemetryOpts(chartDiv, scatter, pvStrings()), plotData, chartDiv);
        observer = fitToContainer(chart, chartDiv);
        if (xRange) chart.setScale('x', { min: xRange[0], max: xRange[1] });
        chartDiv.appendChild(toolbar);
    };

    const load = () => {
        rangeBtn.disabled = true;
        fetch('/api/data/telemetry' + (allTime ? '?range=all' : ''))
            .then(res => res.json())
            .then(data => {
                if (!data || !data.t || data.t.length === 0) {
                    if (observer) observer.disconnect();
                    if (chart) chart.destroy();
                    chart = null;
                    chartDiv.innerText = "Keine Daten gefunden oder DB-Datei nicht erreichbar.";
                    chartDiv.appendChild(toolbar);
                    return;
                }
                rawData = data;
                plotData = toPlotData();
                chartDiv.innerHTML = '';
                build(false);
                loadedCharts.verlauf = true;
            })
            .catch(err => console.error("Telemetry fetch error:", err))
            .finally(() => { rangeBtn.disabled = false; });
    };

    modeBtn.onclick = () => {
        if (!plotData) return;
        scatter = !scatter;
        modeBtn.textContent = scatter ? 'Lines' : 'Scatter';
        build(true);
    };
    pvBtn.onclick = () => {
        mergePv = !mergePv;
        localStorage.setItem('mergePv', mergePv);
        pvBtn.textContent = mergePv ? 'PV einzeln' : 'PV gesamt';
        if (!rawData) return;
        plotData = toPlotData();
        build(true);
    };
    rangeBtn.onclick = () => {
        allTime = !allTime;
        rangeBtn.textContent = allTime ? '1 Tag' : 'Gesamt';
        load();
    };

    load();
}


const hourlyColumnDefs = {
    pv_total_power:                { name: 'PV',              color: '#ffd100', group: 'main' },
    total_charging_capacity:       { name: 'Akku-Ladung',     color: '#11dd00', group: 'main' },
    total_discharge_power:         { name: 'Akku-Entlad.',  color: '#00942c', group: 'main' },
    total_power_of_feeder_network: { name: 'Einspeisung',     color: '#aa00ff', group: 'main' },
    total_power_taken:             { name: 'Netzbezug',       color: '#6c019e', group: 'main' },
    total_power_output:            { name: 'Gesamtleistung',  color: '#c502ab', group: 'second' },
    total_power_enter:             { name: 'Systemverbr.', color: '#0589f5', group: 'main' },
    total_power_load:              { name: 'Verbrauch',       color: '#c94545', group: 'main' },
};

function loadHourlyChart() {
    const chartDiv = document.getElementById('chart-hourly');

    fetch('/api/data/hourly')
        .then(res => res.json())
        .then(data => {
            if (!data || !data.hours || data.hours.length === 0) {
                chartDiv.innerText = "Keine Daten gefunden.";
                return;
            }

            const defs = data.columns.map(col => hourlyColumnDefs[col] || { name: col, color: '#aaaaaa', group: 'main' });
            const groups = [...new Set(defs.map(d => d.group))];
            const xs = data.hours.map((_, i) => i);

            let maxPos = 0, minNeg = 0;
            for (let i = 0; i < xs.length; i++) {
                for (const g of groups) {
                    let pos = 0, neg = 0;
                    data.columns.forEach((col, s) => {
                        if (defs[s].group !== g) return;
                        const v = data[col][i] || 0;
                        if (v >= 0) pos += v; else neg += v;
                    });
                    maxPos = Math.max(maxPos, pos);
                    minNeg = Math.min(minNeg, neg);
                }
            }

            const drawBars = u => {
                const ctx = u.ctx;
                const { left, top, width, height } = u.bbox;
                ctx.save();
                ctx.beginPath();
                ctx.rect(left, top, width, height);
                ctx.clip();
                const slot = (u.valToPos(1, 'x', true) - u.valToPos(0, 'x', true)) * 0.8;
                const barW = slot / groups.length;
                const y0 = u.valToPos(0, 'y', true);
                for (let i = 0; i < xs.length; i++) {
                    const xStart = u.valToPos(i, 'x', true) - slot / 2;
                    groups.forEach((g, gi) => {
                        let pos = 0, neg = 0;
                        data.columns.forEach((col, s) => {
                            if (defs[s].group !== g || !u.series[s + 1].show) return;
                            const v = data[col][i] || 0;
                            const base = v >= 0 ? pos : neg;
                            const yA = u.valToPos(base, 'y', true);
                            const yB = u.valToPos(base + v, 'y', true);
                            ctx.fillStyle = defs[s].color;
                            ctx.fillRect(xStart + gi * barW, Math.min(yA, yB), barW, Math.abs(yB - yA));
                            if (v >= 0) pos += v; else neg += v;
                        });
                    });
                }
                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 1.5 * devicePixelRatio;
                ctx.beginPath();
                ctx.moveTo(left, y0);
                ctx.lineTo(left + width, y0);
                ctx.stroke();
                ctx.restore();
            };

            const kwh = (u, v) => v == null ? '--' : v.toFixed(2) + ' kWh';
            const opts = {
                width: chartDiv.clientWidth || 800,
                height: 300,
                cursor: { drag: { x: false, y: false }, points: { show: false } },
                scales: {
                    x: { time: false, range: [-0.5, xs.length - 0.5] },
                    y: { range: [minNeg * 1.05, maxPos * 1.05] }
                },
                axes: [
                    { ...UPLOT_AXIS, splits: () => xs, rotate: -90, size: 30, values: (u, vals) => vals.map(v => data.hours[v]?.slice(0, 2) ?? '') },
                    labeledAxis('kWh')
                ],
                series: [
                    { label: 'Stunde', value: (u, v) => v == null ? '--' : data.hours[v] },
                    ...defs.map(d => ({ label: d.name, stroke: d.color, fill: d.color, paths: () => null, points: { show: false }, value: kwh }))
                ],
                hooks: { draw: [drawBars] }
            };

            chartDiv.innerHTML = '';
            const chart = new uPlot(opts, [xs, ...data.columns.map(c => data[c])], chartDiv);
            fitToContainer(chart, chartDiv);
            loadedCharts.hourly = true;
        })
        .catch(err => console.error("Hourly fetch error:", err));
}


function openTab(evt, tabId) {
    document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.tab-btn').forEach(el => el.classList.remove('active'));

    document.getElementById(tabId).classList.add('active');
    evt.currentTarget.classList.add('active');

    if (tabId === 'tab-verlauf' && !loadedCharts.verlauf) {
        requestAnimationFrame(() => {
            loadTelemetryChart();
        });
    } else if (tabId === 'tab-hourly' && !loadedCharts.hourly) {
        loadHourlyChart();
    }
}
