(() => {
  const article = document.querySelector('.reader-article');
  const toc = article?.querySelector('[data-reader-toc]');
  if (!toc) return;
  const details = toc.querySelector('details');
  const summary = toc.querySelector('summary');
  const list = toc.querySelector('.reader-toc-list');
  const desktop = window.matchMedia('(min-width: 1280px)');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const items = [...toc.querySelectorAll('a[href^="#"]')].flatMap(link => {
    let heading;
    try { heading = document.getElementById(decodeURIComponent(link.hash.slice(1))); } catch { return []; }
    return heading ? [{ link, heading }] : [];
  });
  if (!items.length) return;
  let active;
  let scheduled = false;
  let userNavigated = false;

  function updateCurrentSection() {
    scheduled = false;
    let current = items[0];
    for (const item of items) {
      if (item.heading.getBoundingClientRect().top <= 100) current = item;
      else break;
    }
    if (window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 3) {
      current = items[items.length - 1];
    }
    if (active === current) return;
    active?.link.removeAttribute('aria-current');
    active = current;
    active.link.setAttribute('aria-current', 'location');
    if (desktop.matches) {
      const linkBounds = active.link.getBoundingClientRect();
      const listBounds = list.getBoundingClientRect();
      if (linkBounds.top < listBounds.top || linkBounds.bottom > listBounds.bottom) {
        list.scrollTop += linkBounds.top - listBounds.top - list.clientHeight / 3;
      }
    }
  }

  function scheduleUpdate() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(updateCurrentSection);
  }

  function applyLayout() {
    details.open = desktop.matches;
    summary.tabIndex = desktop.matches ? -1 : 0;
    scheduleUpdate();
  }

  function moveToHeading(heading, smooth = true) {
    requestAnimationFrame(() => {
      const top = Math.max(0, heading.getBoundingClientRect().top + window.scrollY - 32);
      window.scrollTo({ top, behavior: smooth && !reducedMotion.matches ? 'smooth' : 'instant' });
      if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: true });
      scheduleUpdate();
    });
  }

  items.forEach(({ link, heading }) => {
    link.addEventListener('click', event => {
      event.preventDefault();
      userNavigated = true;
      if (!desktop.matches) details.open = false;
      if (window.location.hash !== link.hash) window.history.pushState(null, '', link.hash);
      moveToHeading(heading);
    });
  });
  details.addEventListener('toggle', () => {
    if (desktop.matches && !details.open) details.open = true;
  });
  desktop.addEventListener('change', applyLayout);
  window.addEventListener('scroll', scheduleUpdate, { passive: true });
  window.addEventListener('resize', scheduleUpdate, { passive: true });
  window.addEventListener('hashchange', scheduleUpdate);
  window.addEventListener('load', () => {
    const item = items.find(({ link }) => link.hash === window.location.hash);
    if (item && !userNavigated) moveToHeading(item.heading, false);
    scheduleUpdate();
  });
  if ('ResizeObserver' in window) new ResizeObserver(scheduleUpdate).observe(article);
  applyLayout();
  updateCurrentSection();
})();
