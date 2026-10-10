const UPLOT_AXIS = { stroke: '#a6a9b0', grid: { stroke: '#283046', width: 1 }, ticks: { stroke: '#283046' }, font: '12px sans-serif' };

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
