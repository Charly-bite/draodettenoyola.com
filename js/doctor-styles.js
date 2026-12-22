/**
 * 5 Professional Doctor Styles Switcher — Dra. Odette Noyola Landázuri
 * Activates floating preview bar on ?estilo=1..5, ?estilos=1, or ?propuestas=1.
 * Default `/` stays 100% clean for patients with Estilo 1 portrait embedded.
 */
(function () {
  'use strict';

  var STYLES = [
    {
      id: '1',
      short: '1 · Clínico',
      name: '1 · Clínico Editorial',
      subtitle: 'Consultorio + Ecógrafo · Teal Clínico',
      captionSub: 'Ginecología y Medicina Materno-Fetal',
      webp: 'img/retrato-odette-estilo-1.webp',
      jpg: 'img/retrato-odette-estilo-1.jpg',
      c1: '#0D7A75',
      c2: '#B15F62'
    },
    {
      id: '2',
      short: '2 · Boutique',
      name: '2 · Boutique Cálido',
      subtitle: 'Consultorio minimalista · Salvia y Arena',
      captionSub: 'Atención Boutique · Chapalita, GDL',
      webp: 'img/retrato-odette-estilo-2.webp',
      jpg: 'img/retrato-odette-estilo-2.jpg',
      c1: '#5B735E',
      c2: '#A86A60'
    },
    {
      id: '3',
      short: '3 · Estudio',
      name: '3 · Estudio Corporativo',
      subtitle: 'Autoridad médica · Azul Pizarra y Perla',
      captionSub: 'Especialista Certificada CMGO y FMF',
      webp: 'img/retrato-odette-estilo-3.webp',
      jpg: 'img/retrato-odette-estilo-3.jpg',
      c1: '#244C66',
      c2: '#824D58'
    },
    {
      id: '4',
      short: '4 · Cercana',
      name: '4 · Medicina Cercana',
      subtitle: 'Calidez maternal · Rosa Polvo y Menta',
      captionSub: 'Acompañamiento Humano en Cada Etapa',
      webp: 'img/retrato-odette-estilo-4.webp',
      jpg: 'img/retrato-odette-estilo-4.jpg',
      c1: '#A95B64',
      c2: '#25746E'
    },
    {
      id: '5',
      short: '5 · Editorial',
      name: '5 · Alta Dirección',
      subtitle: 'Revista médica · Esmeralda y Oro Champán',
      captionSub: 'Alta Especialidad Materno-Fetal',
      webp: 'img/retrato-odette-estilo-5.webp',
      jpg: 'img/retrato-odette-estilo-5.jpg',
      c1: '#0B4F4A',
      c2: '#B39155'
    }
  ];

  function getStyleById(id) {
    for (var i = 0; i < STYLES.length; i++) {
      if (STYLES[i].id === String(id)) return STYLES[i];
    }
    return STYLES[0];
  }

  function applyStyle(id, updateUrl) {
    var st = getStyleById(id);
    document.documentElement.setAttribute('data-doctor-style', st.id);

    var heroWebp = document.getElementById('hero-portrait-webp');
    var heroImg = document.getElementById('hero-portrait-img');
    var captionSub = document.getElementById('hero-portrait-caption-sub');

    if (heroImg && heroImg.getAttribute('src') !== st.jpg) {
      heroImg.classList.add('is-swapping');
      window.setTimeout(function () {
        if (heroWebp) heroWebp.setAttribute('srcset', st.webp);
        heroImg.setAttribute('src', st.jpg);
        heroImg.onload = function () { heroImg.classList.remove('is-swapping'); };
        window.setTimeout(function () { heroImg.classList.remove('is-swapping'); }, 260);
      }, 90);
    } else if (heroWebp) {
      heroWebp.setAttribute('srcset', st.webp);
    }

    if (captionSub) captionSub.textContent = st.captionSub;

    // Sync active state on bar & modal
    var btns = document.querySelectorAll('[data-odette-style-pick]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('is-active', btns[i].getAttribute('data-odette-style-pick') === st.id);
    }

    if (updateUrl && window.history && window.history.replaceState) {
      try {
        var u = new URL(window.location.href);
        u.searchParams.set('estilo', st.id);
        window.history.replaceState(null, '', u.toString());
      } catch (_) {}
    }

    try { sessionStorage.setItem('odette_active_style', st.id); } catch (_) {}
  }

  function buildUI(activeId, openModalInitially) {
    if (document.getElementById('odette-stylebar')) return;

    var bar = document.createElement('div');
    bar.id = 'odette-stylebar';
    bar.className = 'odette-stylebar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Selector de 5 estilos profesionales para Doctora');

    var label = document.createElement('span');
    label.className = 'odette-stylebar__label';
    label.textContent = 'Estilos';
    bar.appendChild(label);

    STYLES.forEach(function (st) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'odette-stylebar__btn' + (st.id === activeId ? ' is-active' : '');
      btn.setAttribute('data-odette-style-pick', st.id);
      btn.innerHTML =
        '<span class="odette-stylebar__swatch" style="background:' + st.c1 + '"></span>' +
        '<span>' + st.short + '</span>';
      btn.addEventListener('click', function () { applyStyle(st.id, true); });
      bar.appendChild(btn);
    });

    var compareBtn = document.createElement('button');
    compareBtn.type = 'button';
    compareBtn.className = 'odette-stylebar__btn odette-stylebar__compare';
    compareBtn.textContent = 'Comparar 5';
    bar.appendChild(compareBtn);

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'odette-stylebar__close';
    closeBtn.setAttribute('aria-label', 'Ocultar selector de estilos');
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', function () {
      bar.remove();
      modal.remove();
      try { sessionStorage.removeItem('odette_style_bar'); } catch (_) {}
    });
    bar.appendChild(closeBtn);

    // Side-by-side 5-style modal
    var modal = document.createElement('div');
    modal.id = 'odette-compare-modal';
    modal.className = 'odette-compare-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', 'Comparar los 5 estilos profesionales de la Dra. Odette');

    var cardsHtml = STYLES.map(function (st) {
      return (
        '<button type="button" class="odette-compare-card' + (st.id === activeId ? ' is-active' : '') + '" data-odette-style-pick="' + st.id + '">' +
          '<picture>' +
            '<source srcset="' + st.webp + '" type="image/webp">' +
            '<img class="odette-compare-card__img" src="' + st.jpg + '" alt="' + st.name + '" loading="lazy">' +
          '</picture>' +
          '<div class="odette-compare-card__body">' +
            '<div class="odette-compare-card__title">' +
              '<span>' + st.name + '</span>' +
              '<span class="odette-compare-card__swatches">' +
                '<span class="odette-stylebar__swatch" style="background:' + st.c1 + '"></span>' +
                '<span class="odette-stylebar__swatch" style="background:' + st.c2 + '"></span>' +
              '</span>' +
            '</div>' +
            '<div class="odette-compare-card__desc">' + st.subtitle + '</div>' +
          '</div>' +
        '</button>'
      );
    }).join('');

    modal.innerHTML =
      '<div class="odette-compare-modal__panel">' +
        '<div class="odette-compare-modal__head">' +
          '<div>' +
            '<h2>5 Estilos Profesionales — Dra. Odette Noyola</h2>' +
            '<p>Toca cualquier estilo para aplicarlo en vivo a toda tu página web (retrato + paleta + tipografía).</p>' +
          '</div>' +
          '<button type="button" class="odette-compare-modal__close" aria-label="Cerrar comparador">✕</button>' +
        '</div>' +
        '<div class="odette-compare-grid">' + cardsHtml + '</div>' +
      '</div>';

    modal.querySelector('.odette-compare-modal__close').addEventListener('click', function () {
      modal.classList.remove('is-open');
    });
    modal.addEventListener('click', function (e) {
      if (e.target === modal) modal.classList.remove('is-open');
    });
    var modalCards = modal.querySelectorAll('.odette-compare-card');
    for (var j = 0; j < modalCards.length; j++) {
      modalCards[j].addEventListener('click', function () {
        var pick = this.getAttribute('data-odette-style-pick');
        applyStyle(pick, true);
        modal.classList.remove('is-open');
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    }

    compareBtn.addEventListener('click', function () {
      modal.classList.add('is-open');
    });

    document.body.appendChild(bar);
    document.body.appendChild(modal);

    if (openModalInitially) {
      modal.classList.add('is-open');
    }
  }

  function init() {
    var params = new URLSearchParams(window.location.search);
    var estiloParam = params.get('estilo');
    var showBarParam = params.get('estilos') || params.get('propuestas');
    var compareParam = params.get('comparar');

    var storedBar = false;
    var storedStyle = null;
    try {
      storedBar = sessionStorage.getItem('odette_style_bar') === '1';
      storedStyle = sessionStorage.getItem('odette_active_style');
    } catch (_) {}

    var hasExplicitParam = Boolean(estiloParam || showBarParam || compareParam);
    if (hasExplicitParam) {
      try { sessionStorage.setItem('odette_style_bar', '1'); } catch (_) {}
    }

    var activeId = estiloParam || (storedBar && storedStyle) || '1';
    if (!/^[1-5]$/.test(String(activeId))) activeId = '1';

    applyStyle(activeId, false);

    if (hasExplicitParam || storedBar) {
      buildUI(activeId, Boolean(compareParam === '1'));
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
