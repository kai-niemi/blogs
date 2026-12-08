(() => {
    const month = new Date().getMonth();

    // Enable snowfall from November through March.
    if (month >= 3 && month <= 9) {
        return;
    }

    const cover = document.querySelector('.post-single .entry-cover');

    if (!cover || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return;
    }

    const canvas = document.createElement('canvas');
    canvas.className = 'snowfall-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    cover.appendChild(canvas);

    const ctx = canvas.getContext('2d');
    const flakes = [];

    function resize() {
        canvas.width = cover.clientWidth;
        canvas.height = cover.clientHeight;
    }

    resize();
    new ResizeObserver(resize).observe(cover);

    for (let i = 0; i < 60; i++) {
        flakes.push({
            x: Math.random() * canvas.width,
            y: Math.random() * canvas.height,
            radius: Math.random() * 1.8 + 0.4,
            speed: Math.random() * 0.6 + 0.2,
            drift: Math.random() * 0.4 - 0.2,
            opacity: Math.random() * 0.5 + 0.2
        });
    }

    function animate() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        for (const flake of flakes) {
            ctx.beginPath();
            ctx.fillStyle = `rgba(255,255,255,${flake.opacity})`;
            ctx.arc(flake.x, flake.y, flake.radius, 0, Math.PI * 2);
            ctx.fill();

            flake.y += flake.speed;
            flake.x += flake.drift;

            if (flake.y > canvas.height) {
                flake.y = -flake.radius;
                flake.x = Math.random() * canvas.width;
            }

            if (flake.x > canvas.width) flake.x = 0;
            if (flake.x < 0) flake.x = canvas.width;
        }

        requestAnimationFrame(animate);
    }

    animate();
})();