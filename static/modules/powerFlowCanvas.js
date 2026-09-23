class PowerFlowCanvas {
    constructor(canvasId) {
        this.canvas = document.getElementById(canvasId);
        this.ctx = this.canvas.getContext('2d');
        this.animationFrame = null;
        this.particles = [];
        
        this.nodes = {
            inverter: { x: 0.55, y: 0.45, imagePath: 'static/images/inverter.jpg' },
            pv: { x: 0.86, y: 0.19, imagePath: 'static/images/pv.jpg' },
            battery: { x: 0.8, y: 0.75, imagePath: 'static/images/akku.jpg' },
            load: { x: 0.20, y: 0.75, imagePath: 'static/images/pc.png' },
            grid: { x: 0.12, y: 0.23, imagePath: 'static/images/netz.jpg' }
        };
        
        this.connections = [
            { from: 'battery', to: 'inverter', active: false, power: 0 },
            { from: 'pv', to: 'inverter', active: false, power: 0 },
            { from: 'inverter', to: 'load', active: false, power: 0 },
            { from: 'inverter', to: 'grid', active: false, power: 0 },
            { from: 'grid', to: 'inverter', active: false, power: 0 },
            { from: 'inverter', to: 'battery', active: false, power: 0 }
        ];
        
        this.resize();
        window.addEventListener('resize', () => this.resize());
        this.animate();
    }
    
    resize() {
        const rect = this.canvas.getBoundingClientRect();
        this.canvas.width = rect.width * window.devicePixelRatio;
        this.canvas.height = rect.height * window.devicePixelRatio;
        this.ctx.scale(window.devicePixelRatio, window.devicePixelRatio);
        this.width = rect.width;
        this.height = rect.height;
    }
    
    updateFlows(data) {
        const pv = data.pv_input_power || 0;
        const load = data.load_combined_power || 0;
        const batPwr = data.battery_power || 0;
        const meter = data.meter_power || 0;
        
        this.connections.forEach(conn => conn.active = false);
        
        if (pv > 10) {
            const pvToInverter = this.connections.find(c => c.from === 'pv' && c.to === 'inverter');
            pvToInverter.active = true;
            pvToInverter.power = pv;
        }
        
        if (batPwr > 10) {
            const batToInverter = this.connections.find(c => c.from === 'battery' && c.to === 'inverter');
            batToInverter.active = true;
            batToInverter.power = batPwr;
        } else if (batPwr < -10) {
            const inverterToBat = this.connections.find(c => c.from === 'inverter' && c.to === 'battery');
            inverterToBat.active = true;
            inverterToBat.power = Math.abs(batPwr);
        }
        
        if (load > 10) {
            const inverterToLoad = this.connections.find(c => c.from === 'inverter' && c.to === 'load');
            inverterToLoad.active = true;
            inverterToLoad.power = load;
        }
        
        if (meter > 10) {
            const inverterToGrid = this.connections.find(c => c.from === 'inverter' && c.to === 'grid');
            inverterToGrid.active = true;
            inverterToGrid.power = meter;
        } else if (meter < -10) {
            const gridToInverter = this.connections.find(c => c.from === 'grid' && c.to === 'inverter');
            gridToInverter.active = true;
            gridToInverter.power = Math.abs(meter);
        }
    }
    
    drawNode(node, x, y) {
        const maxSize = this.ctx.canvas.width * 0.2;
        
        if (!node.image) {
            node.image = new Image();
            node.image.src = node.imagePath || 'static/pc.png';
        }

        if (node.image.complete && node.image.width > 0) {
            const aspectRatio = node.image.width / node.image.height;
            let width = maxSize;
            let height = maxSize;
            
            if (aspectRatio > 1) {
                height = maxSize / aspectRatio;
            } else {
                width = maxSize * aspectRatio;
            }
            
            this.ctx.drawImage(node.image, x - width/2, y - height/2, width, height);
        }
    }
    
    drawConnection(from, to, active, power) {
        const fromNode = this.nodes[from];
        const toNode = this.nodes[to];
        
        const x1 = fromNode.x * this.width;
        const y1 = fromNode.y * this.height;
        const x2 = toNode.x * this.width;
        const y2 = toNode.y * this.height;
        
        this.ctx.strokeStyle = active ? '#b8860b' : '#671515';
        this.ctx.lineWidth = active ? 4 : 2;
        this.ctx.setLineDash([]);
        
        this.ctx.beginPath();
        this.ctx.moveTo(x1, y1);
        this.ctx.lineTo(x2, y2);
        this.ctx.stroke();
        
        if (active && power > 10) {
            const particleCount = Math.min(Math.max(1, Math.floor(power / 100)), 8);
            for (let i = 0; i < particleCount; i++) {
                if (Math.random() < 0.05) {
                    this.particles.push({
                        x: x1,
                        y: y1,
                        targetX: x2,
                        targetY: y2,
                        progress: Math.random() * 0.3,
                        speed: 0.005 + Math.random() * 0.003
                    });
                }
            }
        }
    }
    
    updateParticles() {
        this.particles = this.particles.filter(p => {
            p.progress += p.speed;
            return p.progress < 1;
        });
        
        this.particles.forEach(p => {
            const x = p.x + (p.targetX - p.x) * p.progress;
            const y = p.y + (p.targetY - p.y) * p.progress;
            
            this.ctx.fillStyle = '#ffd100';
            this.ctx.shadowBlur = 10;
            this.ctx.shadowColor = '#ffd100';
            this.ctx.beginPath();
            this.ctx.arc(x, y, 4, 0, Math.PI * 2);
            this.ctx.fill();
            this.ctx.shadowBlur = 0;
        });
    }
    
    draw() {
        this.ctx.clearRect(0, 0, this.width, this.height);
        
        this.connections.forEach(conn => {
            this.drawConnection(conn.from, conn.to, conn.active, conn.power);
        });
        
        this.updateParticles();
        
        Object.entries(this.nodes).forEach(([key, node]) => {
            const x = node.x * this.width;
            const y = node.y * this.height;
            this.drawNode(node, x, y);
        });
    }
    
    animate() {
        this.draw();
        this.animationFrame = requestAnimationFrame(() => this.animate());
    }
    
    destroy() {
        if (this.animationFrame) {
            cancelAnimationFrame(this.animationFrame);
        }
    }
}

let powerFlowCanvas = null;
