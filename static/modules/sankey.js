const SANKEY_NODES = {
    left: [
        { id: 'pv', label: 'PV', color: '#f59e0b' },
        { id: 'batOut', label: 'Akku', color: '#10b981' },
        { id: 'gridIn', label: 'Netz', color: '#aa00ff' }
    ],
    right: [
        { id: 'load', label: 'Verbrauch', color: '#c94545' },
        { id: 'batIn', label: 'Akku', color: '#10b981' },
        { id: 'gridOut', label: 'Netz', color: '#aa00ff' }
    ]
};

class SankeyChart {
    constructor(containerId, options = {}) {
        this.container = document.getElementById(containerId);
        this.canvas = document.createElement('canvas');
        this.canvas.style.width = '100%';
        this.canvas.style.height = '100%';
        this.canvas.style.display = 'block';
        this.container.appendChild(this.canvas);
        this.ctx = this.canvas.getContext('2d');
        this.opts = Object.assign({
            nodeWidth: 18,
            nodePad: 20,
            margin: 10,
            labelGap: 8,
            linkAlpha: 0.35,
            font: '13px sans-serif',
            fontColor: '#cbd5e1'
        }, options);
        this.links = [];
        new ResizeObserver(() => this.resize()).observe(this.container);
        this.resize();
    }

    resize() {
        const dpr = window.devicePixelRatio || 1;
        const w = this.container.clientWidth;
        const h = this.container.clientHeight;
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
        this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this.w = w;
        this.h = h;
        this.draw();
    }

    // links: [{ from: 'pv', to: 'load', value: 1234 }, ...]
    setData(links) {
        this.links = links.filter(l => l.value > 0);
        this.draw();
    }

    layoutColumn(nodes, side, scale, x) {
        const { nodePad, margin } = this.opts;
        const visible = nodes
            .map(n => ({ ...n, value: this.links.filter(l => l[side] === n.id).reduce((s, l) => s + l.value, 0) }))
            .filter(n => n.value > 0);
        const used = visible.reduce((s, n) => s + n.value * scale, 0) + nodePad * Math.max(0, visible.length - 1);
        let y = margin + (this.h - 2 * margin - used) / 2;
        for (const n of visible) {
            n.x = x;
            n.y = y;
            n.height = n.value * scale;
            n.offset = 0;
            y += n.height + nodePad;
        }
        return visible;
    }

    draw() {
        const ctx = this.ctx;
        const { nodeWidth, nodePad, margin, labelGap, linkAlpha, font, fontColor } = this.opts;
        if (!this.w || !this.h) return;
        ctx.clearRect(0, 0, this.w, this.h);
        if (!this.links.length) return;

        const colTotal = (nodes, side) => {
            const vals = nodes.map(n => this.links.filter(l => l[side] === n.id).reduce((s, l) => s + l.value, 0)).filter(v => v > 0);
            return { sum: vals.reduce((a, b) => a + b, 0), count: vals.length };
        };
        const L = colTotal(SANKEY_NODES.left, 'from');
        const R = colTotal(SANKEY_NODES.right, 'to');
        const avail = this.h - 2 * margin;
        const scale = Math.min(
            (avail - nodePad * Math.max(0, L.count - 1)) / L.sum,
            (avail - nodePad * Math.max(0, R.count - 1)) / R.sum
        );
        if (!(scale > 0)) return;

        ctx.font = font;
        const left = this.layoutColumn(SANKEY_NODES.left, 'from', scale, 0);
        const right = this.layoutColumn(SANKEY_NODES.right, 'to', scale, 0);
        const labelWidth = nodes => Math.max(0, ...nodes.flatMap(n => [n.label, Math.round(n.value) + ' W'].map(t => ctx.measureText(t).width))) + labelGap;
        const leftX = margin + labelWidth(left);
        const rightX = this.w - margin - labelWidth(right) - nodeWidth;
        left.forEach(n => n.x = leftX);
        right.forEach(n => n.x = rightX);
        const byId = (arr, id) => arr.find(n => n.id === id);

        for (const link of this.links) {
            const s = byId(left, link.from);
            const t = byId(right, link.to);
            const th = link.value * scale;
            const y0 = s.y + s.offset;
            const y1 = t.y + t.offset;
            s.offset += th;
            t.offset += th;
            const x0 = s.x + nodeWidth;
            const x1 = t.x;
            const xm = (x0 + x1) / 2;

            const grad = ctx.createLinearGradient(x0, 0, x1, 0);
            grad.addColorStop(0, hexToRgba(s.color, linkAlpha));
            grad.addColorStop(1, hexToRgba(t.color, linkAlpha));
            ctx.fillStyle = grad;
            ctx.beginPath();
            ctx.moveTo(x0, y0);
            ctx.bezierCurveTo(xm, y0, xm, y1, x1, y1);
            ctx.lineTo(x1, y1 + th);
            ctx.bezierCurveTo(xm, y1 + th, xm, y0 + th, x0, y0 + th);
            ctx.closePath();
            ctx.fill();
        }

        ctx.textBaseline = 'middle';
        ctx.fillStyle = fontColor;
        const drawNodes = (nodes, align) => {
            for (const n of nodes) {
                ctx.fillStyle = n.color;
                ctx.fillRect(n.x, n.y, nodeWidth, Math.max(1, n.height));
                ctx.fillStyle = fontColor;
                ctx.textAlign = align;
                const lx = align === 'right' ? n.x - labelGap : n.x + nodeWidth + labelGap;
                const cy = n.y + n.height / 2;
                ctx.fillText(n.label, lx, cy - 8);
                ctx.fillText(Math.round(n.value) + ' W', lx, cy + 8);
            }
        };
        drawNodes(left, 'right');
        drawNodes(right, 'left');
    }
}

function hexToRgba(hex, alpha) {
    const v = parseInt(hex.slice(1), 16);
    return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${alpha})`;
}
