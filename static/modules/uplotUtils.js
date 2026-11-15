const UPLOT_AXIS = { stroke: '#a6a9b0', grid: { stroke: '#283046', width: 1 }, ticks: { stroke: '#283046' }, font: '12px sans-serif' };

const labeledAxis = (label, extra = {}) => ({ ...UPLOT_AXIS, label, labelFont: '12px sans-serif', labelSize: 16, labelGap: 0, gap: 3, size: 45, ...extra });

const legendTime = (u, v) => {
    if (v == null) return '--';
    const d = new Date(v * 1000);
    const pad = n => String(n).padStart(2, '0');
    const wd = d.toLocaleDateString('de-DE', { weekday: 'short' });
    return `${wd} ${pad(d.getDate())}.${pad(d.getMonth() + 1)}. ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function hideLegendRows(u, indices) {
    const rows = u.root.querySelectorAll('.u-legend .u-series');
    indices.forEach(i => { if (rows[i]) rows[i].style.display = 'none'; });
}

function fitToContainer(chart, container) {
    container.style.position = 'relative';
    chart.root.style.position = 'absolute';
    chart.root.style.inset = '0';
    const resize = () => {
        if (!container.clientWidth) return;
        const legend = chart.root.querySelector('.u-legend');
        const height = Math.max(100, container.clientHeight - (legend ? legend.offsetHeight : 0));
        const width = container.clientWidth;
        if (width !== chart.width || height !== chart.height) chart.setSize({ width, height });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    return observer;
}

function xDataBounds(u) {
    const xs = u.data[0];
    return xs && xs.length > 1 ? [xs[0], xs[xs.length - 1]] : null;
}

function touchZoomPlugin() {
    return {
        hooks: {
            init: u => {
                const over = u.over;
                over.style.touchAction = 'pan-y';
                let start = null;
                const snapshot = e => {
                    const r = over.getBoundingClientRect();
                    const xs = [...e.touches].map(t => t.clientX - r.left);
                    return {
                        n: xs.length,
                        x: xs.reduce((a, b) => a + b, 0) / xs.length,
                        d: xs.length > 1 ? Math.abs(xs[0] - xs[1]) : 0,
                        min: u.scales.x.min,
                        max: u.scales.x.max,
                        w: r.width
                    };
                };
                over.addEventListener('touchstart', e => { start = snapshot(e); }, { passive: true });
                over.addEventListener('touchmove', e => {
                    const b = xDataBounds(u);
                    if (!start || !b) return;
                    const cur = snapshot(e);
                    if (cur.n !== start.n) { start = cur; return; }
                    const [lo, hi] = b;
                    const span = start.max - start.min;
                    if (cur.n === 1 && span >= hi - lo) return;
                    e.preventDefault();
                    const factor = cur.n > 1 && start.d > 0 && cur.d > 0 ? start.d / cur.d : 1;
                    const newSpan = Math.min(hi - lo, Math.max(span * factor, (hi - lo) / 500));
                    const anchor = start.min + start.x / start.w * span;
                    let min = anchor - cur.x / cur.w * newSpan;
                    min = Math.max(lo, Math.min(min, hi - newSpan));
                    u.setScale('x', { min, max: min + newSpan });
                }, { passive: false });
                const end = e => { start = e.touches.length ? snapshot(e) : null; };
                over.addEventListener('touchend', end);
                over.addEventListener('touchcancel', end);
            }
        }
    };
}

function addRangePresets(toolbar, getChart, presets) {
    presets.forEach(({ label, range }) => {
        const btn = document.createElement('button');
        btn.textContent = label;
        btn.onclick = () => {
            const u = getChart();
            const b = u && xDataBounds(u);
            if (!b) return;
            const [min, max] = range(b[0], b[1]);
            u.setScale('x', { min: Math.max(b[0], min), max: Math.min(b[1], max) });
        };
        toolbar.appendChild(btn);
    });
}
