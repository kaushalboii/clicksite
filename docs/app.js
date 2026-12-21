(() => {
  // 1. Damped pointer-tracked 3D hero orbit
  const stageWrap = document.getElementById('stage-wrap');
  const stage3d = document.getElementById('stage-3d');
  let targetRX = 20;
  let targetRY = -16;
  let currRX = 20;
  let currRY = -16;

  function animateStage() {
    currRX += (targetRX - currRX) * 0.085;
    currRY += (targetRY - currRY) * 0.085;
    const rz = -currRY * 0.14;
    if (stage3d) {
      stage3d.style.transform = `rotateX(${currRX.toFixed(2)}deg) rotateY(${currRY.toFixed(2)}deg) rotateZ(${rz.toFixed(2)}deg)`;
    }
    requestAnimationFrame(animateStage);
  }
  requestAnimationFrame(animateStage);

  if (stageWrap) {
    stageWrap.addEventListener('pointermove', (e) => {
      const rect = stageWrap.getBoundingClientRect();
      const nx = (e.clientX - rect.left) / rect.width - 0.5;
      const ny = (e.clientY - rect.top) / rect.height - 0.5;
      targetRY = nx * 34;
      targetRX = 16 - ny * 26;
    });
    stageWrap.addEventListener('pointerleave', () => {
      targetRX = 20;
      targetRY = -16;
    });
  }

  // Explode / Assemble 3D Layer toggle
  document.querySelectorAll('.stage-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('.stage-pill').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      const view = pill.dataset.view;
      stage3d.classList.toggle('exploded', view === 'exploded');
      stage3d.classList.toggle('assembled', view === 'assembled');
    });
  });

  // 2. Subtle 3D tilt physics on Bento cards
  document.querySelectorAll('.tilt-card').forEach((card) => {
    card.addEventListener('pointermove', (e) => {
      const r = card.getBoundingClientRect();
      const nx = (e.clientX - r.left) / r.width - 0.5;
      const ny = (e.clientY - r.top) / r.height - 0.5;
      card.style.transform = `perspective(900px) rotateX(${(-ny * 6).toFixed(2)}deg) rotateY(${(nx * 6).toFixed(2)}deg) translateY(-2px)`;
    });
    card.addEventListener('pointerleave', () => {
      card.style.transform = '';
    });
  });

  // 3. Interactive Export Format Switcher
  const fmtInfo = {
    png: {
      desc: '<strong>Lossless 1:1 native pixels.</strong> Exact copy of your screen with zero blur or artifacts.',
      tag: 'DEFAULT',
    },
    pdf: {
      desc: '<strong>Multi-page PDF 1.4.</strong> Built natively in Rust with A4, Letter, Legal, Tabloid, or auto-fit sizing.',
      tag: 'RUST PDF',
    },
    webp: {
      desc: '<strong>WebP Lossless or High.</strong> Smaller files than PNG while preserving razor-sharp edges.',
      tag: 'LIGHTER',
    },
    jpg: {
      desc: '<strong>Universal JPG (up to 100%).</strong> Opens everywhere for quick email or slide attachments.',
      tag: 'SHARE',
    },
    svg: {
      desc: '<strong>Lossless SVG 1.1 wrapper.</strong> Embeds exact PNG slices cleanly for Figma and READMEs.',
      tag: 'FIGMA',
    },
  };

  const fmtDesc = document.getElementById('fmt-desc');
  const fmtTag = document.getElementById('fmt-tag');
  document.getElementById('fmt-pills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.fmt-btn');
    if (!btn) return;
    document.querySelectorAll('.fmt-btn').forEach((b) => b.classList.toggle('active', b === btn));
    const info = fmtInfo[btn.dataset.fmt];
    if (info && fmtDesc && fmtTag) {
      fmtDesc.innerHTML = info.desc;
      fmtTag.textContent = info.tag;
    }
  });

  // 4. Interactive 3D Full-Page Capture Simulator
  const simRun = document.getElementById('sim-run');
  const simLog = document.getElementById('sim-log');
  const simFrame = document.getElementById('sim-frame');
  const slices = Array.from(document.querySelectorAll('.sim-slice'));
  let simulating = false;

  simRun?.addEventListener('click', async () => {
    if (simulating) return;
    simulating = true;
    simRun.disabled = true;
    slices.forEach((s) => s.classList.remove('captured'));
    simFrame.style.transform = 'rotateY(-6deg) rotateX(12deg)';

    const logs = [
      'Slice 1/4 captured · headers locked to frame 0',
      'Slice 2/4 stitched · WASM seam delta 0px (1.1ms)',
      'Slice 3/4 waited for lazy media · decoded 1:1',
      'Slice 4/4 footer aligned · Lossless 1:1 PNG ready (1600×3210)',
    ];

    for (let i = 0; i < slices.length; i += 1) {
      simLog.textContent = logs[i];
      slices[i].classList.add('captured');
      await new Promise((r) => setTimeout(r, 560));
    }

    simFrame.style.transform = 'rotateY(0deg) rotateX(0deg) scale(1.02)';
    await new Promise((r) => setTimeout(r, 900));
    simFrame.style.transform = 'rotateY(-12deg) rotateX(8deg)';
    simRun.disabled = false;
    simulating = false;
  });

  // 5. Copy buttons
  async function copyText(text, btn, label) {
    try {
      await navigator.clipboard.writeText(text);
      const prev = btn.textContent;
      btn.textContent = label || 'Copied!';
      setTimeout(() => {
        btn.textContent = prev;
      }, 1500);
    } catch {
      btn.textContent = 'Select & copy';
    }
  }

  document.getElementById('copy-ext-url')?.addEventListener('click', (e) => {
    copyText('chrome://extensions', e.currentTarget, 'Copied chrome://extensions');
  });

  document.getElementById('copy-build-cmd')?.addEventListener('click', (e) => {
    const cmd = document.getElementById('build-cmd')?.textContent || '';
    copyText(cmd, e.currentTarget, 'Copied!');
  });

  // 6. Scroll reveal observer
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add('in');
          io.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.14 },
  );
  document.querySelectorAll('.reveal').forEach((el) => io.observe(el));
})();
