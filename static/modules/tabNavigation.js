let loadedCharts = { verlauf: false, hourly: false };

function loadTelemetryChart() {
    const chartDiv = document.getElementById('plotly-verlauf');

    fetch('/api/data/telemetry')
        .then(res => res.json())
        .then(data => {
            if (!data || !data.t || data.t.length === 0) {
                chartDiv.innerText = "Keine Daten gefunden oder DB-Datei nicht erreichbar.";
                return;
            }

            const traces = [
                {
                    x: data.t, y: data.pv_input_power, name: 'PV',
                    type: 'scattergl', mode: 'markers', marker: { size: 2, color: '#ffd100' },
                    yaxis: 'y2'
                },
                {
                    x: data.t, y: data.load_combined_power, name: 'Verbrauch',
                    type: 'scattergl', mode: 'markers', marker: { size: 2, color: '#c94545' },
                    yaxis: 'y2'
                },
                {
                    x: data.t, y: data.battery_power, name: 'Akku',
                    type: 'scattergl', mode: 'markers', marker: { size: 2, color: '#00aaff' },
                    yaxis: 'y2'
                },
                {
                    x: data.t, y: data.meter_power, name: 'Netz',
                    type: 'scattergl', mode: 'markers', marker: { size: 2, color: '#aa00ff' },
                    yaxis: 'y2'
                },
                {
                    x: data.t, y: data.battery_soc, name: 'Akku %',
                    type: 'scattergl', mode: 'lines', line: { color: '#11dd00', width: 1.5 },
                    fill: 'tozeroy', fillcolor: 'rgba(143, 238, 20, 0.05)',
                    yaxis: 'y1'
                },
            ];

            const layout = {
                template: 'plotly_dark',
                paper_bgcolor: 'rgba(0,0,0,0)',
                plot_bgcolor: 'rgba(0,0,0,0)',
                hovermode: 'closest',
                hoverlabel: { bgcolor: '#1e293b', font: { color: '#f0f9ff' }, bordercolor: '#475569' },
                legend: { font: { color: '#cbd5e1' }, y: 0.95 },
                yaxis: { title: { text: 'Akku %', font: { color: '#cbd5e1' } }, side: 'right', range: [0, 100], tickfont: { color: '#a6a9b0' }, gridcolor: '#283046' },
                yaxis2: { title: { text: 'Watt', font: { color: '#cbd5e1' } }, range: [-3100, 8300], side: 'left', overlaying: 'y', tickfont: { color: '#a6a9b0' }, gridcolor: '#283046' },
                xaxis: { tickfont: { color: '#a6a9b0' }, gridcolor: '#283046' },
                updatemenus: [{
                    buttons: [
                        { method: 'restyle', label: 'Scatter', args: [{ mode: 'markers' }, [0, 1, 2, 3]] },
                        { method: 'restyle', label: 'Lines', args: [{ mode: 'lines' }, [0, 1, 2, 3]] },
                    ],
                    showactive: false,
                    font: { color: '#cbd5e1' },
                    x: 1.06,
                    y: 1,
                }],
                margin: { t: 10, r: 20, b: 30, l: 60 },
            };

            Plotly.newPlot(chartDiv, traces, layout, { responsive: true });
            loadedCharts.verlauf = true;
        })
        .catch(err => console.error("Telemetry fetch error:", err));
}


const hourlyColumnDefs = {
    pv_total_power:                { name: 'PV',              color: '#ffd100', group: 'main' },
    total_charging_capacity:       { name: 'Akku-Ladung',     color: '#11dd00', group: 'main' },
    total_discharge_power:         { name: 'Akku-Entladung',  color: '#00942c', group: 'main' },
    total_power_of_feeder_network: { name: 'Einspeisung',     color: '#aa00ff', group: 'main' },
    total_power_taken:             { name: 'Netzbezug',       color: '#6c019e', group: 'main' },
    total_power_output:            { name: 'Gesamtleistung',  color: '#c502ab', group: 'second' },
    total_power_enter:             { name: 'Systemverbrauch', color: '#0589f5', group: 'main' },
    total_power_load:              { name: 'Verbrauch',       color: '#c94545', group: 'main' },
};

function loadHourlyChart() {
    const chartDiv = document.getElementById('plotly-hourly');

    fetch('/api/data/hourly')
        .then(res => res.json())
        .then(data => {
            if (!data || !data.hours || data.hours.length === 0) {
                chartDiv.innerText = "Keine Daten gefunden.";
                return;
            }

            const traces = data.columns.map(col => {
                const def = hourlyColumnDefs[col] || { name: col, color: '#aaaaaa', group: 'main' };
                return {
                    type: 'bar',
                    x: data.hours,
                    y: data[col],
                    name: def.name,
                    marker: { color: def.color },
                    offsetgroup: def.group
                };
            });

            const layout = {
                template: 'plotly_dark',
                hovermode: 'x unified',
                barmode: 'relative',
                paper_bgcolor: 'rgba(0,0,0,0)',
                plot_bgcolor: 'rgba(0,0,0,0)',
                yaxis: {
                    zeroline: true,
                    zerolinecolor: '#ffffff',
                    zerolinewidth: 1.5,
                    title: 'kWh',
                },
                legend: {
                    x: 0.02, y: 0.98,
                    xanchor: 'left', yanchor: 'top',
                    bgcolor: 'rgba(10, 10, 10, 0.5)',
                    bordercolor: 'rgba(255, 255, 255, 0.2)',
                    borderwidth: 1
                },
                margin: { t: 0, r: 20, b: 20, l: 50 }
            };

            Plotly.newPlot(chartDiv, traces, layout, { responsive: true });
            loadedCharts.hourly = true;
        })
        .catch(err => console.error("Hourly fetch error:", err));
}


function openTab(evt, tabId) {
    document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.tab-btn').forEach(el => el.classList.remove('active'));

    document.getElementById(tabId).classList.add('active');
    evt.currentTarget.classList.add('active');

    if (tabId === 'tab-verlauf') {
        const chartDiv = document.getElementById('plotly-verlauf');

        if (!loadedCharts.verlauf) {
            requestAnimationFrame(() => {
                loadTelemetryChart();
            });
        } else {
            Plotly.Plots.resize(chartDiv);
        }
    } else if (tabId === 'tab-hourly' && !loadedCharts.hourly) {
        loadHourlyChart();
    }
}
