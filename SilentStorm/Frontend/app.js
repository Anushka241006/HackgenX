// Basic smooth scroll for in-page navigation on landing page.
document.querySelectorAll('.main-nav a').forEach((anchor) => {
  anchor.addEventListener('click', (event) => {
    event.preventDefault();
    const targetSelector = anchor.getAttribute('href');
    const target = document.querySelector(targetSelector);

    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });
});
