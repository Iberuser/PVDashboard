const SANKEY_NODES = {
    left: [
        {id: 'pv', label: t('kpi.pv'), color: '#f59e0b'},
        {id: 'batOut', label: t('series.battery'), color: '#10b981'},
        {id: 'gridIn', label: t('series.grid'), color: '#aa00ff'}
    ],
    right: [
        {id: 'load', label: t('series.consumption'), color: '#c94545'},
        {id: 'batIn', label: t('series.battery'), color: '#10b981'},
        {id: 'gridOut', label: t('series.grid'), color: '#aa00ff'},
        {id: 'loss', label: t('series.losses'), color: '#64748b'}
    ]
};

const SANKEY_MIN_GRID_FLOW = 7;

/**
 * Two-column Sankey diagram (sources left, sinks right) rendered on a canvas.
 * The canvas fills its container and redraws automatically on container resize.
 */
class SankeyChart {
    constructor(containerId, options = {}) {
        this.container = document.getElementById(containerId);

        this.canvas = document.createElement('canvas');
        this.canvas.style.width = '100%';
        this.canvas.style.height = '100%';
        this.canvas.style.display = 'block';
        this.container.appendChild(this.canvas);

        this.context = this.canvas.getContext('2d');
        this.options = Object.assign({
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

    /**
     * Matches the canvas backing store to the container size and device pixel ratio, then redraws.
     */
    resize() {
        const pixelRatio = window.devicePixelRatio || 1;
        const width = this.container.clientWidth;
        const height = this.container.clientHeight;

        this.canvas.width = Math.round(width * pixelRatio);
        this.canvas.height = Math.round(height * pixelRatio);
        this.context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);

        this.width = width;
        this.height = height;
        this.draw();
    }

    /**
     * Replaces the displayed flows and redraws. Links with value <= 0 are ignored.
     *
     * @param {{from: string, to: string, value: number}[]} links
     */
    setData(links) {
        this.links = links.filter(link => link.value > 0);
        this.draw();
    }

    /**
     * Sums the values of all links attached to a node on the given side.
     *
     * @param {string} nodeId
     * @param {'from'|'to'} side  'from' for source nodes, 'to' for sink nodes
     */
    getNodeValue(nodeId, side) {
        return this.links
            .filter(link => link[side] === nodeId)
            .reduce((sum, link) => sum + link.value, 0);
    }

    /**
     * Returns the nodes of one column that carry flow, with their total value attached.
     * Nodes without any flow are omitted.
     */
    getVisibleNodes(nodes, side) {
        return nodes
            .map(node => ({...node, value: this.getNodeValue(node.id, side)}))
            .filter(node => node.value > 0);
    }

    /**
     * Computes the pixel-per-watt scale so that both columns (including padding) fit the available height.
     * The tighter column determines the scale. Returns a non-positive or NaN value if nothing fits.
     */
    computeScale(leftNodes, rightNodes) {
        const {nodePad, margin} = this.options;
        const availableHeight = this.height - 2 * margin;

        const scaleForColumn = nodes => {
            const totalValue = nodes.reduce((sum, node) => sum + node.value, 0);
            const totalPadding = nodePad * Math.max(0, nodes.length - 1);
            return (availableHeight - totalPadding) / totalValue;
        };

        return Math.min(scaleForColumn(leftNodes), scaleForColumn(rightNodes));
    }

    /**
     * Assigns position and height to each node of one column.
     * The column is vertically centered; nodes are stacked in definition order separated by nodePad.
     * Resets each node's link offset, which tracks where the next link attaches.
     */
    layoutColumn(nodes, scale, positionX) {
        const {nodePad, margin} = this.options;
        const usedHeight = nodes.reduce((sum, node) => sum + node.value * scale, 0)
            + nodePad * Math.max(0, nodes.length - 1);

        let positionY = margin + (this.height - 2 * margin - usedHeight) / 2;

        for (const node of nodes) {
            node.x = positionX;
            node.y = positionY;
            node.height = node.value * scale;
            node.offset = 0;
            positionY += node.height + nodePad;
        }
    }

    /**
     * Returns the width needed for the widest label line (name or value) of a column, plus labelGap.
     * Requires the font to be set on the context beforehand.
     */
    measureLabelWidth(nodes) {
        const textWidths = nodes.flatMap(node => [
            this.context.measureText(node.label).width,
            this.context.measureText(Math.round(node.value) + ' W').width
        ]);

        return Math.max(0, ...textWidths) + this.options.labelGap;
    }

    /**
     * Draws one link as a band from its source to its sink with a horizontal color gradient.
     * Links are stacked on each node in drawing order, advancing the node offsets.
     */
    drawLink(link, sourceNode, targetNode, scale) {
        const {nodeWidth, linkAlpha} = this.options;
        const context = this.context;

        const thickness = link.value * scale;
        const startY = sourceNode.y + sourceNode.offset;
        const endY = targetNode.y + targetNode.offset;
        sourceNode.offset += thickness;
        targetNode.offset += thickness;

        const startX = sourceNode.x + nodeWidth;
        const endX = targetNode.x;
        const middleX = (startX + endX) / 2;

        const gradient = context.createLinearGradient(startX, 0, endX, 0);
        gradient.addColorStop(0, hexToRgba(sourceNode.color, linkAlpha));
        gradient.addColorStop(1, hexToRgba(targetNode.color, linkAlpha));

        context.fillStyle = gradient;
        context.beginPath();
        context.moveTo(startX, startY);
        context.bezierCurveTo(middleX, startY, middleX, endY, endX, endY);
        context.lineTo(endX, endY + thickness);
        context.bezierCurveTo(middleX, endY + thickness, middleX, startY + thickness, startX, startY + thickness);
        context.closePath();
        context.fill();
    }

    /**
     * Draws the node bars of one column plus their two-line labels (name, rounded watts).
     * align = 'right' places labels left of the bar, 'left' places them right of it.
     * Bars are at least 1 px high so tiny flows remain visible.
     */
    drawNodes(nodes, align) {
        const {nodeWidth, labelGap, fontColor} = this.options;
        const context = this.context;

        context.textAlign = align;

        for (const node of nodes) {
            context.fillStyle = node.color;
            context.fillRect(node.x, node.y, nodeWidth, Math.max(1, node.height));

            const labelX = align === 'right' ? node.x - labelGap : node.x + nodeWidth + labelGap;
            const centerY = node.y + node.height / 2;

            context.fillStyle = fontColor;
            context.fillText(node.label, labelX, centerY - 8);
            context.fillText(formatUnit(node.value, 'W'), labelX, centerY + 8);
        }
    }

    /**
     * Renders the full diagram.
     * Clears and stops early if the canvas has no size, there are no links,
     * or the content cannot be scaled into the available height.
     */
    draw() {
        const {nodeWidth, margin, font} = this.options;

        if (!this.width || !this.height) {
            return;
        }

        this.context.clearRect(0, 0, this.width, this.height);

        if (!this.links.length) {
            return;
        }

        const leftNodes = this.getVisibleNodes(SANKEY_NODES.left, 'from');
        const rightNodes = this.getVisibleNodes(SANKEY_NODES.right, 'to');

        const scale = this.computeScale(leftNodes, rightNodes);
        if (!(scale > 0)) {
            return;
        }

        // Labels sit outside the bars, so the bar positions depend on the measured label widths.
        this.context.font = font;
        const leftX = margin + this.measureLabelWidth(leftNodes);
        const rightX = this.width - margin - this.measureLabelWidth(rightNodes) - nodeWidth;

        this.layoutColumn(leftNodes, scale, leftX);
        this.layoutColumn(rightNodes, scale, rightX);

        for (const link of this.links) {
            const sourceNode = leftNodes.find(node => node.id === link.from);
            const targetNode = rightNodes.find(node => node.id === link.to);
            this.drawLink(link, sourceNode, targetNode, scale);
        }

        this.context.textBaseline = 'middle';
        this.drawNodes(leftNodes, 'right');
        this.drawNodes(rightNodes, 'left');
    }
}


/**
 * Turns one live sample into Sankey links ({ from, to, value } in W).
 *
 * Sources (PV, battery discharge, grid import) are distributed onto sinks (consumption, battery charge,
 * grid feed-in) so that no flow exceeds what its source delivers and no sink receives more than it takes.
 * Special cases:
 * - Battery discharge is assigned first (consumption, then feed-in), because its value is exact.
 * - PV fills what is left (consumption, then battery charge, then feed-in). PV never appears as the source
 *   of power it did not produce, e.g. when the battery is force-charged from the grid.
 * - Grid import covers the remaining consumption and battery charge.
 * - Loss: PV strings are measured on the DC side, all other values on the AC side. Any surplus of sources
 *   over sinks is attributed to PV conversion loss and returned as a link to the "loss" node. It is capped
 *   at the current PV power, so it disappears when PV produces nothing.
 * - Grid values below SANKEY_MIN_GRID_FLOW (W) in either direction are treated as zero to suppress meter noise.
 * - Zero-value links are omitted.
 *
 * @param {number} pvPower       PV power (W, DC, >= 0)
 * @param {number} loadPower     Consumption (W, >= 0)
 * @param {number} batteryPower  Battery power (W, > 0 discharging, < 0 charging)
 * @param {number} meterPower    Grid power (W, > 0 feed-in, < 0 import)
 */
function computeSankeyLinks(pvPower, loadPower, batteryPower, meterPower) {
    const batteryCharge = Math.max(0, -batteryPower);
    const batteryDischarge = Math.max(0, batteryPower);
    const gridFeedIn = meterPower > SANKEY_MIN_GRID_FLOW ? meterPower : 0;
    const gridImport = meterPower < -SANKEY_MIN_GRID_FLOW ? -meterPower : 0;

    const totalSources = pvPower + batteryDischarge + gridImport;
    const totalSinks = loadPower + batteryCharge + gridFeedIn;
    const pvLoss = Math.min(pvPower, Math.max(0, totalSources - totalSinks));

    const remainingSinkDemand = {load: loadPower, batIn: batteryCharge, gridOut: gridFeedIn};
    const links = [];

    // Greedily fills the targets in the given order; each sink can only absorb its remaining demand.
    const allocate = (sourceId, availableAmount, targetIds) => {
        for (const targetId of targetIds) {
            const flowValue = Math.min(availableAmount, remainingSinkDemand[targetId]);
            if (flowValue <= 0) {
                continue;
            }

            links.push({from: sourceId, to: targetId, value: flowValue});
            remainingSinkDemand[targetId] -= flowValue;
            availableAmount -= flowValue;
        }
    };

    allocate('batOut', batteryDischarge, ['load', 'gridOut']);
    allocate('pv', pvPower - pvLoss, ['load', 'batIn', 'gridOut']);
    allocate('gridIn', gridImport, ['load', 'batIn']);

    if (pvLoss > 0) {
        links.push({from: 'pv', to: 'loss', value: pvLoss});
    }

    return links;
}

/**
 * Converts a '#rrggbb' color into an rgba() string with the given alpha.
 */
function hexToRgba(hexColor, alpha) {
    const colorValue = parseInt(hexColor.slice(1), 16);
    const red = (colorValue >> 16) & 255;
    const green = (colorValue >> 8) & 255;
    const blue = colorValue & 255;

    return `rgba(${red},${green},${blue},${alpha})`;
}
