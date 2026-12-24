/**
 * Blog API Routes
 * Full CRUD for blog posts with Markdown support and static HTML generation
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const { marked } = require('marked');
const slugify = require('slugify');
const multer = require('multer');
const { requireAuth } = require('./middleware');

const router = express.Router();

// ─── File paths ───
const POSTS_FILE = path.join(__dirname, '..', 'data', 'blog-posts.json');
const BLOG_DIR = path.join(__dirname, '..', 'blog');
const TEMPLATE_FILE = path.join(__dirname, '..', 'templates', 'blog-post.html');
const BLOG_INDEX_TEMPLATE = path.join(__dirname, '..', 'templates', 'blog-index.html');
const BLOG_UPLOAD_DIR = path.join(__dirname, '..', 'img', 'blog');
const SITE_URL = 'https://draodettenoyola.com';
const ASSET_VERSION = '7.0';
const FAVICON_VERSION = '7.0';

// ─── Ensure directories exist ───
[path.dirname(POSTS_FILE), BLOG_DIR, BLOG_UPLOAD_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// ─── Multer for blog cover images ───
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, BLOG_UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
    cb(null, name);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.webp'];
    cb(null, allowed.includes(path.extname(file.originalname).toLowerCase()));
  }
});

// ─── Helpers ───
function readPosts() {
  try {
    return JSON.parse(fs.readFileSync(POSTS_FILE, 'utf-8'));
  } catch {
    return [];
  }
}

function writePosts(posts) {
  fs.writeFileSync(POSTS_FILE, JSON.stringify(posts, null, 2), 'utf-8');
}

function generateSlug(title) {
  return slugify(title, { lower: true, strict: true, locale: 'es' });
}

function escapeAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildSeoTitle(post) {
  if (post.seoTitle && post.seoTitle.trim().length <= 60) {
    return post.seoTitle.trim();
  }
  const suffix = ' | Dra. Odette';
  const base = (post.title || '').trim();
  if (base.length + suffix.length <= 60) {
    return `${base}${suffix}`;
  }
  return `${base.slice(0, 60 - suffix.length - 1).trim()}…${suffix}`;
}

function buildMetaDescription(post) {
  const raw = (post.metaDescription || post.excerpt || '').replace(/\s+/g, ' ').trim();
  if (raw.length <= 155) return raw;
  return `${raw.slice(0, 152).trim()}...`;
}

function resolveCoverPaths(coverImage) {
  const clean = (coverImage || 'img/hero-portrait.jpg')
    .replace(/^https?:\/\/draodettenoyola\.com\//i, '')
    .replace(/^\.\.\//, '')
    .replace(/^\/+/, '');
  return {
    relSrc: `../${clean}`,
    absUrl: `${SITE_URL}/${clean}`
  };
}

function stripMarkdownToText(md) {
  return String(md || '')
    .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/gm, '')
    .replace(/^\s*\|(.+)\|\s*$/gm, (_, row) =>
      row
        .split('|')
        .map(cell => cell.trim())
        .filter(Boolean)
        .join(' — ') + '.'
    )
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*|__/g, '')
    .replace(/(^|\s)\*([^*]+)\*/g, '$1$2')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*>\s*/gm, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractFaqEntries(markdown) {
  const faqEntries = [];
  const faqRegex = /^#{2,3}\s+(¿[^\n?]+\?)\s*\r?\n+([\s\S]*?)(?=\r?\n#{1,6}\s|\r?\n>\s|$)/gim;
  let fm;
  while ((fm = faqRegex.exec(markdown || '')) !== null) {
    const q = fm[1].trim();
    const a = stripMarkdownToText(fm[2]);
    if (q && a && a.length >= 25) {
      faqEntries.push({
        '@type': 'Question',
        name: q,
        acceptedAnswer: { '@type': 'Answer', text: a }
      });
    }
  }
  return faqEntries;
}

function isMaternoFetalPost(post) {
  const hay = `${post.slug || ''} ${post.title || ''} ${(post.tags || []).join(' ')}`.toLowerCase();
  return /estructural|tamizaje|embarazo|alto-riesgo|materno|prenatal|fetal|preeclampsia/.test(hay);
}

function buildContextualServicesHtml(post) {
  const isMfm = isMaternoFetalPost(post);
  const cards = isMfm
    ? [
        {
          href: '/tamizaje-genetico-guadalajara.html',
          title: 'Tamizaje Genético 1er Trimestre ($2,000 MXN)',
          desc: 'Translucencia nucal, marcadores FMF y cribado de preeclampsia en semanas 11.0–13.6.'
        },
        {
          href: '/ultrasonido-estructural.html',
          title: 'Ultrasonido Estructural Fetal ($2,000 MXN)',
          desc: 'Evaluación anatómica órgano por órgano (semanas 18–24) con GE Voluson HDlive y certificación FMF.'
        },
        {
          href: '/control-prenatal-alto-riesgo-guadalajara.html',
          title: 'Control Prenatal y Embarazo de Alto Riesgo ($1,000 MXN)',
          desc: 'Vigilancia de preeclampsia, diabetes gestacional y Doppler con subespecialista Materno Fetal en Chapalita.'
        }
      ]
    : [
        {
          href: '/chequeo-ginecologico-guadalajara.html',
          title: 'Chequeo Ginecológico Completo ($1,400 MXN)',
          desc: 'Consulta especializada, Papanicolaou, colposcopía, vaginoscopía, ultrasonido pélvico y mamas en una sola cita.'
        },
        {
          href: '/consulta-ginecologica-guadalajara.html',
          title: 'Consulta Ginecológica Integral ($1,000 MXN)',
          desc: 'Diagnóstico y tratamiento personalizado de SOP, miomas, infecciones, anticoncepción y control hormonal.'
        },
        {
          href: '/ultrasonido-estructural.html',
          title: 'Ultrasonido Estructural y Medicina Materno Fetal ($2,000 MXN)',
          desc: 'Diagnóstico prenatal avanzado con tecnología GE Voluson HDlive en Chapalita Oriente.'
        }
      ];

  return `
      <aside class="related-services-box" aria-label="Servicios médicos relacionados">
        <h2>Servicios Relacionados en Nuestro Consultorio</h2>
        <div class="related-services-grid">
          ${cards
            .map(
              c => `<a href="${c.href}" class="related-service-card">
            <strong>${c.title}</strong>
            <span>${c.desc}</span>
          </a>`
            )
            .join('\n          ')}
        </div>
      </aside>`;
}

function buildStrictGtagSnippet() {
  return `  <!-- Google tag (gtag.js) -->
  <script async src="https://www.googletagmanager.com/gtag/js?id=G-KT9E760LFF"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    if (/^(www\\.)?draodettenoyola\\.com$/i.test(window.location.hostname)) {
      gtag('js', new Date());
      gtag('config', 'G-KT9E760LFF');
    }
  </script>`;
}

// Configure marked for safe HTML output
marked.setOptions({
  breaks: true,
  gfm: true
});

// ═══════════════════════════════════════
//  CRUD Operations
// ═══════════════════════════════════════

// GET /api/blog/posts — List all posts
router.get('/posts', requireAuth, (req, res) => {
  const posts = readPosts();
  const summaries = posts.map(({ content, ...rest }) => ({
    ...rest,
    contentLength: content ? content.length : 0
  }));
  res.json(summaries);
});

// GET /api/blog/posts/:slug — Get a single post with full content
router.get('/posts/:slug', requireAuth, (req, res) => {
  const posts = readPosts();
  const post = posts.find(p => p.slug === req.params.slug);
  if (!post) {
    return res.status(404).json({ error: 'Post no encontrado' });
  }
  res.json(post);
});

// POST /api/blog/posts — Create a new post
router.post('/posts', requireAuth, upload.single('coverImage'), (req, res) => {
  const posts = readPosts();
  const { title, seoTitle, excerpt, content, tags, metaDescription, metaKeywords, ctaTopic } = req.body;

  if (!title || !content) {
    return res.status(400).json({ error: 'Título y contenido son requeridos' });
  }

  let slug = generateSlug(title);
  let slugCounter = 1;
  const originalSlug = slug;
  while (posts.find(p => p.slug === slug)) {
    slug = `${originalSlug}-${slugCounter++}`;
  }

  const newPost = {
    slug,
    title,
    seoTitle: seoTitle || '',
    excerpt: excerpt || '',
    content,
    coverImage: req.file ? `img/blog/${req.file.filename}` : '',
    tags: tags ? (typeof tags === 'string' ? tags.split(',').map(t => t.trim()) : tags) : [],
    metaDescription: metaDescription || excerpt || '',
    metaKeywords: metaKeywords || '',
    ctaTopic: ctaTopic || '',
    status: 'draft',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    publishedAt: null
  };

  posts.push(newPost);
  writePosts(posts);

  res.status(201).json({ success: true, post: newPost });
});

// PUT /api/blog/posts/:slug — Update a post
router.put('/posts/:slug', requireAuth, upload.single('coverImage'), (req, res) => {
  const posts = readPosts();
  const idx = posts.findIndex(p => p.slug === req.params.slug);

  if (idx === -1) {
    return res.status(404).json({ error: 'Post no encontrado' });
  }

  const { title, seoTitle, excerpt, content, tags, metaDescription, metaKeywords, ctaTopic } = req.body;

  if (title) posts[idx].title = title;
  if (seoTitle !== undefined) posts[idx].seoTitle = seoTitle;
  if (excerpt !== undefined) posts[idx].excerpt = excerpt;
  if (content !== undefined) posts[idx].content = content;
  if (metaDescription !== undefined) posts[idx].metaDescription = metaDescription;
  if (metaKeywords !== undefined) posts[idx].metaKeywords = metaKeywords;
  if (ctaTopic !== undefined) posts[idx].ctaTopic = ctaTopic;
  if (tags) {
    posts[idx].tags = typeof tags === 'string' ? tags.split(',').map(t => t.trim()) : tags;
  }
  if (req.file) {
    posts[idx].coverImage = `img/blog/${req.file.filename}`;
  }

  posts[idx].updatedAt = new Date().toISOString();
  writePosts(posts);

  if (posts[idx].status === 'published') {
    generateStaticPost(posts[idx]);
    generateBlogIndex(posts);
  }

  res.json({ success: true, post: posts[idx] });
});

// DELETE /api/blog/posts/:slug — Delete a post
router.delete('/posts/:slug', requireAuth, (req, res) => {
  const posts = readPosts();
  const idx = posts.findIndex(p => p.slug === req.params.slug);

  if (idx === -1) {
    return res.status(404).json({ error: 'Post no encontrado' });
  }

  const post = posts[idx];
  const htmlPath = path.join(BLOG_DIR, `${post.slug}.html`);
  if (fs.existsSync(htmlPath)) {
    fs.unlinkSync(htmlPath);
  }

  if (post.coverImage && post.coverImage.startsWith('img/blog/')) {
    const imgPath = path.join(__dirname, '..', post.coverImage);
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
  }

  posts.splice(idx, 1);
  writePosts(posts);
  generateBlogIndex(posts);

  res.json({ success: true });
});

// ═══════════════════════════════════════
//  Publish / Unpublish
// ═══════════════════════════════════════

router.post('/posts/:slug/publish', requireAuth, (req, res) => {
  const posts = readPosts();
  const idx = posts.findIndex(p => p.slug === req.params.slug);

  if (idx === -1) {
    return res.status(404).json({ error: 'Post no encontrado' });
  }

  posts[idx].status = 'published';
  posts[idx].publishedAt = posts[idx].publishedAt || new Date().toISOString();
  posts[idx].updatedAt = new Date().toISOString();

  writePosts(posts);
  generateStaticPost(posts[idx]);
  generateBlogIndex(posts);

  res.json({ success: true, post: posts[idx] });
});

router.post('/posts/:slug/unpublish', requireAuth, (req, res) => {
  const posts = readPosts();
  const idx = posts.findIndex(p => p.slug === req.params.slug);

  if (idx === -1) {
    return res.status(404).json({ error: 'Post no encontrado' });
  }

  posts[idx].status = 'draft';
  posts[idx].updatedAt = new Date().toISOString();

  const htmlPath = path.join(BLOG_DIR, `${posts[idx].slug}.html`);
  if (fs.existsSync(htmlPath)) {
    fs.unlinkSync(htmlPath);
  }

  writePosts(posts);
  generateBlogIndex(posts);

  res.json({ success: true, post: posts[idx] });
});

// ═══════════════════════════════════════
//  Static HTML Generation
// ═══════════════════════════════════════

function generateStaticPost(post) {
  try {
    let template;
    if (fs.existsSync(TEMPLATE_FILE)) {
      template = fs.readFileSync(TEMPLATE_FILE, 'utf-8');
    } else {
      template = getDefaultTemplate();
    }

    const htmlContent = marked
      .parse(post.content || '')
      .replace(/<table>([\s\S]*?)<\/table>/g, '<div class="blog-table-wrap"><table>$1</table></div>');
    const isPortraitCover = /retrato-/i.test(post.coverImage || '');
    const heroClass = isPortraitCover ? 'blog-hero blog-hero--portrait' : 'blog-hero';
    const coverImgClass = isPortraitCover ? 'blog-hero__cover blog-hero__cover--portrait' : 'blog-hero__cover';
    const coverWidth = isPortraitCover ? '864' : '1200';
    const coverHeight = isPortraitCover ? '1152' : '675';
    const publishDate = post.publishedAt
      ? new Date(post.publishedAt).toLocaleDateString('es-MX', {
          year: 'numeric',
          month: 'long',
          day: 'numeric'
        })
      : '';

    const seoTitle = buildSeoTitle(post);
    const metaDesc = buildMetaDescription(post);
    const { relSrc, absUrl } = resolveCoverPaths(post.coverImage);
    const ctaTopic = post.ctaTopic || post.title;
    const waText = encodeURIComponent(
      `Hola Dra. Odette, leí su guía sobre ${ctaTopic} y me gustaría agendar una cita en Chapalita.`
    );
    const waUrl = `https://wa.me/523327905726?text=${waText}`;
    const relatedServicesHtml = buildContextualServicesHtml(post);

    let html = template
      .replace(/\{\{seoTitle\}\}/g, escapeAttr(seoTitle))
      .replace(/\{\{title\}\}/g, post.title)
      .replace(/\{\{titleAttr\}\}/g, escapeAttr(post.title))
      .replace(/\{\{metaDescription\}\}/g, escapeAttr(metaDesc))
      .replace(/\{\{metaKeywords\}\}/g, escapeAttr(post.metaKeywords || ''))
      .replace(/\{\{slug\}\}/g, post.slug)
      .replace(/\{\{excerpt\}\}/g, post.excerpt || '')
      .replace(/\{\{content\}\}/g, htmlContent)
      .replace(/\{\{coverImage\}\}/g, relSrc)
      .replace(/\{\{coverImageAbs\}\}/g, absUrl)
      .replace(/\{\{heroClass\}\}/g, heroClass)
      .replace(/\{\{coverImgClass\}\}/g, coverImgClass)
      .replace(/\{\{coverWidth\}\}/g, coverWidth)
      .replace(/\{\{coverHeight\}\}/g, coverHeight)
      .replace(/\{\{publishDate\}\}/g, publishDate)
      .replace(/\{\{waUrl\}\}/g, waUrl)
      .replace(/\{\{ctaTopic\}\}/g, ctaTopic)
      .replace(/\{\{relatedServices\}\}/g, relatedServicesHtml)
      .replace(/\{\{tags\}\}/g, (post.tags || []).map(t => `<span class="blog-tag">${t}</span>`).join(' '));

    const faqEntries = extractFaqEntries(post.content || '');
    const postUrl = `${SITE_URL}/blog/${post.slug}.html`;

    const graphNodes = [
      {
        '@type': ['BlogPosting', 'MedicalWebPage'],
        '@id': `${postUrl}#article`,
        headline: post.title,
        description: metaDesc,
        image: absUrl,
        url: postUrl,
        mainEntityOfPage: { '@type': 'WebPage', '@id': postUrl },
        inLanguage: 'es-MX',
        datePublished: post.publishedAt || new Date().toISOString(),
        dateModified: post.updatedAt || new Date().toISOString(),
        author: { '@id': `${SITE_URL}/#physician` },
        publisher: { '@id': `${SITE_URL}/#clinic` }
      },
      {
        '@type': 'Physician',
        '@id': `${SITE_URL}/#physician`,
        name: 'Dra. Odette Noyola Landázuri',
        alternateName: 'Dra. Giselle Odette Noyola Landázuri',
        url: `${SITE_URL}/`,
        image: `${SITE_URL}/img/dra-odette-noyola-ginecologa-guadalajara.jpg`,
        telephone: '+523327905726',
        medicalSpecialty: [
          'https://schema.org/Gynecologic',
          'https://schema.org/Obstetric'
        ],
        hasCredential: [
          { '@type': 'EducationalOccupationalCredential', credentialCategory: 'Cédula Profesional SEP', identifier: '13408368' },
          { '@type': 'EducationalOccupationalCredential', credentialCategory: 'Cédula Especialidad Ginecología y Obstetricia SEP', identifier: '14815515' },
          { '@type': 'EducationalOccupationalCredential', credentialCategory: 'Cédula Subespecialidad Medicina Materno Fetal SEP', identifier: '15692501' },
          { '@type': 'EducationalOccupationalCredential', credentialCategory: 'Certificación CMGO y Fetal Medicine Foundation (FMF)' }
        ],
        worksFor: { '@id': `${SITE_URL}/#clinic` },
        sameAs: [
          'https://instagram.com/draodettenoyola',
          'https://maps.app.goo.gl/hC2AvsH8k1GJ1PmG7',
          'https://pubmed.ncbi.nlm.nih.gov/42586580/',
          'https://doi.org/10.1111/jog.70449',
          'https://www.doctosan.com/mx/es/medico/guadalajara/dra-odette-noyola-landazuri-materno-fetal-ginecologia-y-obstetricia-guadalajara-3r7jgo/',
          'https://www.doctoralia.com.mx/odette-noyola-landazuri/ginecologo/guadalajara'
        ]
      },
      {
        '@type': 'MedicalClinic',
        '@id': `${SITE_URL}/#clinic`,
        name: 'Consultorio Dra. Odette Noyola Landázuri · Ginecología y Medicina Materno Fetal',
        url: `${SITE_URL}/`,
        telephone: '+523327905726',
        priceRange: '$1,000 - $2,000 MXN',
        areaServed: ['Guadalajara', 'Zapopan', 'Chapalita', 'Chapalita Oriente'],
        address: {
          '@type': 'PostalAddress',
          streetAddress: 'Av. Niño Obrero 1538, Chapalita Oriente',
          addressLocality: 'Zapopan',
          addressRegion: 'Jalisco',
          postalCode: '45040',
          addressCountry: 'MX'
        },
        geo: {
          '@type': 'GeoCoordinates',
          latitude: 20.665716,
          longitude: -103.407222
        },
        openingHoursSpecification: [
          {
            '@type': 'OpeningHoursSpecification',
            dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
            opens: '15:00',
            closes: '20:00'
          },
          {
            '@type': 'OpeningHoursSpecification',
            dayOfWeek: 'Saturday',
            opens: '09:00',
            closes: '14:00'
          }
        ],
        sameAs: [
          'https://instagram.com/draodettenoyola',
          'https://maps.app.goo.gl/hC2AvsH8k1GJ1PmG7',
          'https://www.doctosan.com/mx/es/medico/guadalajara/dra-odette-noyola-landazuri-materno-fetal-ginecologia-y-obstetricia-guadalajara-3r7jgo/',
          'https://www.doctoralia.com.mx/odette-noyola-landazuri/ginecologo/guadalajara'
        ]
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Inicio', item: `${SITE_URL}/` },
          { '@type': 'ListItem', position: 2, name: 'Blog Médico', item: `${SITE_URL}/blog/` },
          { '@type': 'ListItem', position: 3, name: post.title, item: postUrl }
        ]
      }
    ];

    if (faqEntries.length > 0) {
      graphNodes.push({
        '@type': 'FAQPage',
        '@id': `${postUrl}#faq`,
        mainEntity: faqEntries
      });
    }

    const schemaJsonLd = JSON.stringify(
      {
        '@context': 'https://schema.org',
        '@graph': graphNodes
      },
      null,
      2
    );

    if (!html.includes('G-KT9E760LFF')) {
      html = html.replace('<head>', `<head>\n${buildStrictGtagSnippet()}`);
    }

    if (!html.includes('application/ld+json')) {
      html = html.replace('</head>', `  <script type="application/ld+json">\n${schemaJsonLd}\n  </script>\n</head>`);
    }

    if (!html.includes('main.js')) {
      html = html.replace('</body>', `  <script src="../js/main.js?v=${ASSET_VERSION}" defer></script>\n</body>`);
    }

    const outputPath = path.join(BLOG_DIR, `${post.slug}.html`);
    fs.writeFileSync(outputPath, html, 'utf-8');
    console.log(`✅ Generated: blog/${post.slug}.html (FAQs: ${faqEntries.length})`);
  } catch (err) {
    console.error('Error generating static post:', err);
  }
}

function generateBlogIndex(posts, options = {}) {
  try {
    const published = posts
      .filter(p => p.status === 'published')
      .sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));

    let template;
    if (fs.existsSync(BLOG_INDEX_TEMPLATE)) {
      template = fs.readFileSync(BLOG_INDEX_TEMPLATE, 'utf-8');
    } else {
      template = getDefaultBlogIndexTemplate();
    }

    const cardsHTML = published
      .map(post => {
        const date = new Date(post.publishedAt).toLocaleDateString('es-MX', {
          year: 'numeric',
          month: 'long',
          day: 'numeric'
        });
        const { relSrc } = resolveCoverPaths(post.coverImage);
        const isPortrait = /retrato-/i.test(post.coverImage || '');
        const imgClass = isPortrait ? 'blog-card__img blog-card__img--portrait' : 'blog-card__img';
        return `
      <article class="blog-card">
        <a href="/blog/${post.slug}.html" class="blog-card__link">
          <div class="blog-card__media">
            <img src="${relSrc}" alt="${escapeAttr(post.title)}" class="${imgClass}" width="600" height="400" loading="lazy">
          </div>
          <div class="blog-card__body">
            <time class="blog-card__date">${date}</time>
            <h2 class="blog-card__title">${post.title}</h2>
            <p class="blog-card__excerpt">${post.excerpt}</p>
            <div class="blog-card__tags">${(post.tags || []).map(t => `<span class="blog-tag">${t}</span>`).join(' ')}</div>
            <span class="blog-card__read">Leer guía médica →</span>
          </div>
        </a>
      </article>`;
      })
      .join('\n');

    const html = template.replace('{{blogCards}}', cardsHTML);
    const outputPath = path.join(BLOG_DIR, 'index.html');

    // Write blog/index.html FIRST, then regenerate sitemap and optionally push
    fs.writeFileSync(outputPath, html, 'utf-8');
    console.log(`✅ Generated: blog/index.html (${published.length} posts)`);

    try {
      const { regenerateSitemap, autoPushToGitHub } = require('./seo');
      regenerateSitemap();
      if (process.env.SKIP_GIT_PUSH !== '1' && !options.skipAutoPush) {
        autoPushToGitHub('chore(blog): actualizar articulos y sitemap.xml').catch(() => {});
      }
    } catch (_) {}
  } catch (err) {
    console.error('Error generating blog index:', err);
  }
}

// ─── Default templates (fallback) ───
function getDefaultTemplate() {
  return `<!DOCTYPE html>
<html lang="es-MX">
<head>
${buildStrictGtagSnippet()}
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{{seoTitle}}</title>
  <meta name="description" content="{{metaDescription}}">
  <meta name="keywords" content="{{metaKeywords}}">
  <meta name="author" content="Dra. Giselle Odette Noyola Landázuri">
  <meta name="robots" content="index, follow">
  <meta name="geo.region" content="MX-JAL">
  <meta name="geo.placename" content="Guadalajara, Zapopan">
  <link rel="canonical" href="https://draodettenoyola.com/blog/{{slug}}.html">
  <meta property="og:url" content="https://draodettenoyola.com/blog/{{slug}}.html">
  <meta property="og:locale" content="es_MX">
  <meta property="og:type" content="article">
  <meta property="og:title" content="{{seoTitle}}">
  <meta property="og:description" content="{{metaDescription}}">
  <meta property="og:image" content="{{coverImageAbs}}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="{{seoTitle}}">
  <meta name="twitter:description" content="{{metaDescription}}">
  <meta name="twitter:image" content="{{coverImageAbs}}">
  <link rel="icon" type="image/svg+xml" href="../img/favicon.svg?v=${FAVICON_VERSION}">
  <link rel="icon" type="image/png" sizes="32x32" href="../img/favicon-32x32.png?v=${FAVICON_VERSION}">
  <link rel="shortcut icon" href="../favicon.ico?v=${FAVICON_VERSION}">
  <link rel="apple-touch-icon" sizes="180x180" href="../img/apple-touch-icon.png?v=${FAVICON_VERSION}">
  <meta name="theme-color" content="#094D49">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=EB+Garamond:wght@400;500;600&family=Inter:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@500;600;700;800&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #FAF8F5;
      --surface-low: #F4F1EC;
      --surface: #FFFFFF;
      --border: rgba(22, 38, 36, 0.11);
      --border-fallback: #E5E1D8;
      --ink: #162624;
      --body-ink: #333F3C;
      --muted: #46524F;
      --teal-900: #094D49;
      --teal-800: #0B5E59;
      --teal-700: #0D6E69;
      --teal-600: #0D7A75;
      --teal-100: #E5F2F0;
      --teal-50: #F2F8F7;
      --rose-600: #A63C47;
      --rose-50: #FDF6F6;
      --wa-green: #12834A;
      --wa-green-hover: #0D693A;
      --font-editorial: 'EB Garamond', 'Cormorant Garamond', Georgia, serif;
      --font-heading: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;
      --font-body: 'Inter', system-ui, -apple-system, sans-serif;
    }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: var(--font-body); background: var(--bg); color: var(--body-ink); line-height: 1.75; overflow-x: clip; -webkit-font-smoothing: antialiased; }
    .blog-topbar { background: var(--teal-900); color: var(--teal-100); border-bottom: 1px solid rgba(255, 255, 255, 0.08); font-family: var(--font-heading); font-size: 0.76rem; font-weight: 500; letter-spacing: 0.01em; }
    .blog-topbar__inner { max-width: 860px; margin: 0 auto; padding: 0.42rem 1.5rem; display: flex; align-items: center; justify-content: space-between; gap: 0.4rem 1rem; flex-wrap: wrap; }
    .blog-topbar__phone { color: #FFFFFF; text-decoration: none; font-weight: 600; white-space: nowrap; font-variant-numeric: tabular-nums; transition: opacity 0.15s ease; }
    .blog-topbar__phone:hover { opacity: 0.88; text-decoration: underline; }
    .blog-header { background: rgba(250, 248, 245, 0.96); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); border-bottom: 1px solid var(--border); padding: 0.85rem 0; position: sticky; top: 0; z-index: 100; }
    .blog-header__inner { max-width: 860px; margin: 0 auto; padding: 0 1.5rem; display: flex; align-items: center; justify-content: space-between; gap: 0.75rem 1.25rem; flex-wrap: wrap; }
    .blog-header__nav { display: flex; align-items: center; gap: 0.4rem 1.15rem; flex-wrap: wrap; }
    .blog-header__back { color: var(--ink); text-decoration: none; font-family: var(--font-heading); font-weight: 600; font-size: 0.86rem; letter-spacing: -0.005em; transition: color 0.15s ease; }
    .blog-header__back:hover { color: var(--teal-700); }
    .blog-header__cta { background: var(--wa-green); color: #FFFFFF; text-decoration: none; font-family: var(--font-heading); font-weight: 700; font-size: 0.84rem; padding: 0.56rem 1.1rem; border-radius: 10px; white-space: nowrap; box-shadow: 0 4px 12px rgba(18, 131, 74, 0.22); transition: background 0.15s ease, transform 0.15s ease, box-shadow 0.15s ease; }
    .blog-header__cta:hover { background: var(--wa-green-hover); transform: translateY(-1px); box-shadow: 0 6px 16px rgba(18, 131, 74, 0.28); }
    .blog-hero { max-width: 860px; margin: 2.5rem auto 0; padding: 0 1.5rem; }
    .blog-hero__cover { width: 100%; height: auto; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 14px; border: 1px solid var(--border); box-shadow: 0 20px 44px -18px rgba(9, 77, 73, 0.14); margin-bottom: 1.75rem; display: block; background: var(--surface-low); }
    .blog-hero--portrait { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 2.25rem; align-items: center; }
    .blog-hero--portrait .blog-hero__meta { order: 1; min-width: 0; }
    .blog-hero--portrait .blog-hero__cover--portrait { order: 2; width: 100%; aspect-ratio: 3 / 4; object-fit: cover; object-position: center 14%; margin-bottom: 0; border-radius: 14px; border: 1px solid var(--border); box-shadow: 0 20px 44px -18px rgba(9, 77, 73, 0.16); }
    .blog-hero__date { display: inline-block; color: var(--teal-700); font-family: var(--font-heading); font-size: 0.78rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; }
    .blog-hero__title { font-family: var(--font-editorial); font-size: clamp(2rem, 4.4vw, 2.8rem); font-weight: 500; line-height: 1.15; letter-spacing: -0.015em; color: var(--teal-900); margin: 0.65rem 0 1rem; }
    .blog-hero__excerpt { color: var(--muted); font-size: 1.05rem; line-height: 1.66; }
    .blog-tags { display: flex; gap: 0.45rem; flex-wrap: wrap; margin-top: 1.15rem; }
    .blog-tag { background: var(--teal-50); color: var(--teal-900); border: 1px solid var(--border); padding: 0.25rem 0.72rem; border-radius: 999px; font-family: var(--font-heading); font-size: 0.76rem; font-weight: 600; }
    .blog-content { max-width: 860px; margin: 2.25rem auto 4rem; padding: 0 1.5rem; }
    .blog-content h2 { font-family: var(--font-editorial); font-size: clamp(1.55rem, 2.8vw, 1.95rem); font-weight: 500; line-height: 1.22; letter-spacing: -0.01em; margin: 2.35rem 0 0.85rem; color: var(--teal-900); }
    .blog-content h3 { font-family: var(--font-heading); font-size: 1.12rem; font-weight: 600; line-height: 1.35; letter-spacing: -0.01em; margin: 1.6rem 0 0.6rem; color: var(--ink); }
    .blog-content p { margin-bottom: 1.1rem; color: var(--body-ink); line-height: 1.75; }
    .blog-content ul, .blog-content ol { margin: 0.9rem 0 1.25rem 1.45rem; color: var(--body-ink); }
    .blog-content li { margin-bottom: 0.55rem; line-height: 1.72; }
    .blog-content li::marker { color: var(--teal-600); font-weight: 600; }
    .blog-content blockquote { border-left: 3px solid var(--teal-600); padding: 1rem 1.35rem; margin: 1.65rem 0; background: var(--surface-low); border-radius: 0 12px 12px 0; color: var(--body-ink); }
    .blog-content blockquote p:last-child { margin-bottom: 0; }
    .blog-content img { max-width: 100%; height: auto; border-radius: 14px; border: 1px solid var(--border); margin: 1.5rem 0; }
    .blog-content strong { color: var(--ink); font-weight: 600; }
    .blog-content code { background: var(--teal-50); color: var(--teal-900); border: 1px solid var(--border); padding: 0.08rem 0.42rem; border-radius: 6px; font-family: var(--font-heading); font-size: 0.88em; font-weight: 600; font-variant-numeric: tabular-nums; }
    .blog-content a { color: var(--teal-700); text-decoration: underline; text-underline-offset: 3px; text-decoration-color: rgba(13, 110, 105, 0.35); transition: color 0.15s ease, text-decoration-color 0.15s ease; }
    .blog-content a:hover { color: var(--teal-900); text-decoration-color: var(--teal-900); }
    .blog-table-wrap { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; margin: 1.5rem 0 1.9rem; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); box-shadow: 0 4px 18px -10px rgba(9, 77, 73, 0.1); }
    .blog-content table { width: 100%; border-collapse: collapse; font-size: 0.92rem; line-height: 1.55; min-width: 520px; font-variant-numeric: tabular-nums; }
    .blog-content th { background: var(--teal-900); color: #FFFFFF; font-family: var(--font-heading); font-weight: 600; font-size: 0.85rem; letter-spacing: 0.01em; text-align: left; padding: 0.85rem 1rem; border-bottom: 1px solid var(--teal-900); }
    .blog-content td { padding: 0.8rem 1rem; border-bottom: 1px solid var(--border); color: var(--body-ink); vertical-align: top; }
    .blog-content tbody tr:last-child td { border-bottom: none; }
    .blog-content tbody tr:nth-child(even) { background: var(--bg); }
    .blog-content td strong { color: var(--ink); font-weight: 600; }
    .blog-content td a { color: var(--teal-700); font-weight: 600; }
    .article-wa-cta {
      margin: 2.5rem 0; padding: 1.65rem 1.75rem; border-radius: 14px;
      background: var(--surface-low);
      border: 1px solid var(--border);
      border-left: 3px solid var(--teal-900);
    }
    .article-wa-cta h2 { margin: 0 0 0.55rem; font-family: var(--font-editorial); font-size: 1.55rem; font-weight: 500; line-height: 1.22; color: var(--teal-900); }
    .article-wa-cta p { margin-bottom: 1.15rem; color: var(--body-ink); font-size: 0.96rem; line-height: 1.65; }
    .article-wa-actions { display: flex; flex-wrap: wrap; gap: 0.7rem; align-items: center; }
    .btn-wa-article {
      display: inline-flex; align-items: center; gap: 0.45rem; background: var(--wa-green); color: #FFFFFF !important;
      text-decoration: none !important; font-family: var(--font-heading); font-weight: 700; padding: 0.78rem 1.35rem; border-radius: 10px; font-size: 0.9rem;
      box-shadow: 0 4px 14px rgba(18, 131, 74, 0.22); transition: background 0.15s ease, transform 0.15s ease;
    }
    .btn-wa-article:hover { background: var(--wa-green-hover); transform: translateY(-1px); }
    .btn-tel-article {
      display: inline-flex; align-items: center; gap: 0.4rem; background: var(--surface); color: var(--teal-900) !important;
      text-decoration: none !important; font-family: var(--font-heading); font-weight: 600; padding: 0.76rem 1.15rem; border-radius: 10px; font-size: 0.88rem;
      border: 1px solid rgba(9, 77, 73, 0.28); transition: background 0.15s ease, border-color 0.15s ease, transform 0.15s ease;
    }
    .btn-tel-article:hover { background: var(--teal-50); border-color: var(--teal-900); transform: translateY(-1px); }
    .related-services-box { margin: 2.3rem 0; padding: 1.6rem; background: var(--surface-low); border: 1px solid var(--border); border-radius: 14px; }
    .related-services-box h2 { margin: 0 0 1rem; font-family: var(--font-editorial); font-size: 1.5rem; font-weight: 500; line-height: 1.22; color: var(--teal-900); }
    .related-services-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.9rem; }
    .related-service-card {
      display: block; padding: 1.05rem 1.1rem; background: var(--surface); border: 1px solid var(--border);
      border-radius: 12px; text-decoration: none !important; transition: border-color 0.2s ease, transform 0.2s ease, box-shadow 0.2s ease;
    }
    .related-service-card:hover { border-color: var(--teal-600); transform: translateY(-2px); box-shadow: 0 12px 28px -14px rgba(9, 77, 73, 0.16); }
    .related-service-card strong { display: block; color: var(--teal-900); font-family: var(--font-heading); font-size: 0.93rem; font-weight: 700; line-height: 1.35; margin-bottom: 0.35rem; font-variant-numeric: tabular-nums; }
    .related-service-card span { display: block; color: var(--muted); font-size: 0.85rem; line-height: 1.5; }
    .author-box {
      margin-top: 2.3rem; padding: 1.5rem 1.6rem; background: var(--surface); border: 1px solid var(--border);
      border-left: 3px solid var(--rose-600); border-radius: 12px; box-shadow: 0 4px 18px -12px rgba(22, 38, 36, 0.08);
    }
    .author-box__label { font-family: var(--font-heading); font-size: 0.74rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: var(--rose-600); margin-bottom: 0.35rem; }
    .author-box__name { font-family: var(--font-editorial); font-size: 1.48rem; font-weight: 500; line-height: 1.2; color: var(--teal-900); margin-bottom: 0.45rem; }
    .author-box__bio { font-size: 0.9rem; color: var(--muted); line-height: 1.62; margin-bottom: 0.85rem; }
    .author-box__cedulas { display: flex; flex-wrap: wrap; gap: 0.45rem; font-size: 0.77rem; }
    .author-box__cedulas span { background: var(--teal-50); color: var(--teal-900); border: 1px solid rgba(9, 77, 73, 0.14); padding: 0.25rem 0.65rem; border-radius: 6px; font-family: var(--font-heading); font-weight: 600; font-variant-numeric: tabular-nums; }
    .author-box__cedulas span.author-box__chip--rose { background: var(--rose-50); color: var(--rose-600); border-color: rgba(166, 60, 71, 0.24); }
    .blog-footer { background: var(--teal-900); color: var(--teal-100); border-top: 1px solid rgba(255, 255, 255, 0.08); padding: 2.25rem 0; text-align: center; font-size: 0.88rem; line-height: 1.65; }
    .blog-footer__inner { max-width: 860px; margin: 0 auto; padding: 0 1.5rem; }
    .blog-footer a { color: #FFFFFF; text-decoration: underline; text-underline-offset: 3px; text-decoration-color: rgba(255, 255, 255, 0.45); font-weight: 600; }
    .blog-footer a:hover { text-decoration-color: #FFFFFF; }
    .blog-footer__meta { margin-top: 0.55rem; font-size: 0.78rem; color: rgba(229, 242, 240, 0.82); }
    .mobile-sticky-cta { display: none; }
    @media (max-width: 768px) {
      body { padding-bottom: calc(68px + env(safe-area-inset-bottom, 0px)); }
      .blog-topbar__inner { padding: 0.4rem 1rem; font-size: 0.72rem; line-height: 1.4; }
      .blog-header { padding: 0.65rem 0; }
      .blog-header__inner { padding: 0 1rem; gap: 0.5rem 0.75rem; }
      .blog-header__nav { gap: 0.35rem 0.8rem; }
      .blog-header__back { font-size: 0.82rem; }
      .blog-header__cta { font-size: 0.8rem; padding: 0.48rem 0.88rem; }
      .blog-hero { margin-top: 1.5rem; padding: 0 1rem; }
      .blog-content { padding: 0 1rem; margin-bottom: 3rem; }
      .blog-hero--portrait { grid-template-columns: 1fr; gap: 1.25rem; }
      .blog-hero--portrait .blog-hero__cover--portrait { order: 1; max-width: 280px; aspect-ratio: 3 / 4; object-position: center 14%; margin: 0 auto; }
      .blog-hero--portrait .blog-hero__meta { order: 2; }
      .blog-content table { font-size: 0.84rem; min-width: 460px; }
      .blog-content th, .blog-content td { padding: 0.65rem 0.75rem; }
      .article-wa-cta, .related-services-box, .author-box { padding: 1.25rem; }
      .mobile-sticky-cta {
        display: grid; grid-template-columns: 1.2fr 1fr 1fr; gap: 6px;
        position: fixed; left: 0; right: 0; bottom: 0; z-index: 1001;
        background: rgba(250, 248, 245, 0.98); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
        border-top: 1px solid var(--border); box-shadow: 0 -6px 20px rgba(9, 77, 73, 0.08);
        padding: 8px 8px calc(8px + env(safe-area-inset-bottom, 0px));
      }
      .mobile-sticky-cta a {
        display: inline-flex; align-items: center; justify-content: center; gap: 0.3rem;
        min-height: 44px; min-width: 0; padding: 8px 6px; border-radius: 10px;
        font-family: var(--font-heading); font-size: 0.78rem; font-weight: 700;
        text-decoration: none; white-space: nowrap;
      }
      .mobile-sticky-cta a.cta-wa { background: var(--wa-green); color: #FFFFFF; }
      .mobile-sticky-cta a.cta-call { background: var(--teal-900); color: #FFFFFF; }
      .mobile-sticky-cta a.cta-map { background: var(--surface); color: var(--teal-900); border: 1px solid var(--border); }
    }
  </style>
</head>
<body>
  <div class="blog-topbar">
    <div class="blog-topbar__inner">
      <span class="blog-topbar__hours">L–V 3:00–8:00 p.m. · Sáb 9:00–2:00 p.m. · Chapalita Oriente, Guadalajara</span>
      <a href="tel:+523327905726" class="blog-topbar__phone" aria-label="Llamar al consultorio 33 2790 5726">Tel. 33 2790 5726</a>
    </div>
  </div>
  <header class="blog-header">
    <div class="blog-header__inner">
      <nav class="blog-header__nav" aria-label="Navegación del blog">
        <a href="/" class="blog-header__back">← Inicio</a>
        <a href="/blog/" class="blog-header__back">Blog Médico</a>
        <a href="/chequeo-ginecologico-guadalajara.html" class="blog-header__back">Chequeo $1,400</a>
        <a href="/ultrasonido-estructural.html" class="blog-header__back">Ultrasonido Estructural</a>
      </nav>
      <a href="{{waUrl}}" class="blog-header__cta" target="_blank" rel="noopener noreferrer">Agendar Cita</a>
    </div>
  </header>
  <main>
    <div class="{{heroClass}}">
      <img src="{{coverImage}}" alt="{{titleAttr}}" class="{{coverImgClass}}" width="{{coverWidth}}" height="{{coverHeight}}">
      <div class="blog-hero__meta">
        <time class="blog-hero__date">{{publishDate}}</time>
        <h1 class="blog-hero__title">{{title}}</h1>
        <p class="blog-hero__excerpt">{{excerpt}}</p>
        <div class="blog-tags">{{tags}}</div>
      </div>
    </div>
    <article class="blog-content">
      {{content}}

      <section class="article-wa-cta" aria-label="Agendar consulta en Guadalajara">
        <h2>¿Deseas una valoración médica en Guadalajara o Zapopan?</h2>
        <p>Atención en consultorio privado en <strong>Av. Niño Obrero 1538, Col. Chapalita Oriente, C.P. 45040</strong>. Agenda tu cita directamente por WhatsApp o llamada.</p>
        <div class="article-wa-actions">
          <a href="{{waUrl}}" class="btn-wa-article" target="_blank" rel="noopener noreferrer">💬 Agendar por WhatsApp (33 2790 5726)</a>
          <a href="tel:+523327905726" class="btn-tel-article">📞 Llamar al Consultorio</a>
          <a href="https://maps.app.goo.gl/hC2AvsH8k1GJ1PmG7" class="btn-tel-article" target="_blank" rel="noopener noreferrer">📍 Cómo llegar</a>
        </div>
      </section>

      {{relatedServices}}

      <section class="author-box" aria-label="Revisión clínica y credenciales médicas">
        <div class="author-box__label">Revisión Clínica · Medicina Basada en Evidencia</div>
        <div class="author-box__name">Dra. Giselle Odette Noyola Landázuri</div>
        <p class="author-box__bio">Médica Cirujana por la Universidad de Guadalajara (UDG), Especialista en Ginecología y Obstetricia y Subespecialista en Medicina Materno Fetal por la UMAE Hospital de Gineco-Obstetricia CMNO (IMSS). Certificada por el Consejo Mexicano de Ginecología y Obstetricia (CMGO) y la Fetal Medicine Foundation (FMF).</p>
        <div class="author-box__cedulas">
          <span>Céd. Prof. SEP: 13408368</span>
          <span>Céd. Esp. SEP: 14815515</span>
          <span>Céd. Subesp. Materno-Fetal: 15692501</span>
          <span class="author-box__chip--rose">Certificada CMGO · FMF</span>
        </div>
      </section>
    </article>
  </main>
  <footer class="blog-footer">
    <div class="blog-footer__inner">
      <p>Dra. Giselle Odette Noyola Landázuri · Av. Niño Obrero 1538, Chapalita Oriente, Zapopan / Guadalajara · <a href="{{waUrl}}" target="_blank" rel="noopener noreferrer">Agendar Cita</a> · <a href="/aviso-de-privacidad.html">Aviso de Privacidad</a></p>
      <p class="blog-footer__meta">L–V 15:00–20:00 · Sáb 09:00–14:00 · Tel. <a href="tel:+523327905726">33 2790 5726</a> · Céd. Prof. 13408368 · Esp. 14815515 · Subesp. MMF 15692501</p>
    </div>
  </footer>
  <nav class="mobile-sticky-cta" aria-label="Acciones rápidas de cita">
    <a href="{{waUrl}}" class="cta-wa" target="_blank" rel="noopener noreferrer">💬 WhatsApp</a>
    <a href="tel:+523327905726" class="cta-call">📞 Llamar</a>
    <a href="https://maps.app.goo.gl/hC2AvsH8k1GJ1PmG7" class="cta-map" target="_blank" rel="noopener noreferrer">📍 Cómo llegar</a>
  </nav>
</body>
</html>`;
}

function getDefaultBlogIndexTemplate() {
  const indexSchema = JSON.stringify(
    {
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'CollectionPage',
          '@id': `${SITE_URL}/blog/#collection`,
          name: 'Blog de Ginecología y Materno Fetal GDL | Dra. Odette',
          description:
            'Guías médicas de ginecología, chequeo anual, SOP, VPH y ultrasonido estructural en Guadalajara y Zapopan por la Dra. Odette Noyola. Citas: 33 2790 5726.',
          url: `${SITE_URL}/blog/`,
          inLanguage: 'es-MX',
          author: { '@id': `${SITE_URL}/#physician` },
          publisher: { '@id': `${SITE_URL}/#clinic` }
        },
        {
          '@type': 'Physician',
          '@id': `${SITE_URL}/#physician`,
          name: 'Dra. Odette Noyola Landázuri',
          alternateName: 'Dra. Giselle Odette Noyola Landázuri',
          url: `${SITE_URL}/`,
          telephone: '+523327905726'
        },
        {
          '@type': 'MedicalClinic',
          '@id': `${SITE_URL}/#clinic`,
          name: 'Consultorio Dra. Odette Noyola Landázuri · Ginecología y Medicina Materno Fetal',
          url: `${SITE_URL}/`,
          telephone: '+523327905726',
          priceRange: '$1,000 - $2,000 MXN',
          address: {
            '@type': 'PostalAddress',
            streetAddress: 'Av. Niño Obrero 1538, Chapalita Oriente',
            addressLocality: 'Zapopan',
            addressRegion: 'Jalisco',
            postalCode: '45040',
            addressCountry: 'MX'
          },
          openingHoursSpecification: [
            {
              '@type': 'OpeningHoursSpecification',
              dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
              opens: '15:00',
              closes: '20:00'
            },
            {
              '@type': 'OpeningHoursSpecification',
              dayOfWeek: 'Saturday',
              opens: '09:00',
              closes: '14:00'
            }
          ]
        },
        {
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: 'Inicio', item: `${SITE_URL}/` },
            { '@type': 'ListItem', position: 2, name: 'Blog Médico', item: `${SITE_URL}/blog/` }
          ]
        }
      ]
    },
    null,
    2
  );

  return `<!DOCTYPE html>
<html lang="es-MX">
<head>
${buildStrictGtagSnippet()}
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Blog de Ginecología y Materno Fetal GDL | Dra. Odette</title>
  <meta name="description" content="Guías médicas de ginecología, chequeo anual, SOP, VPH y ultrasonido estructural en Guadalajara y Zapopan por la Dra. Odette Noyola. Citas: 33 2790 5726.">
  <meta name="author" content="Dra. Giselle Odette Noyola Landázuri">
  <meta name="robots" content="index, follow">
  <meta name="geo.region" content="MX-JAL">
  <meta name="geo.placename" content="Guadalajara, Zapopan">
  <link rel="canonical" href="https://draodettenoyola.com/blog/">
  <meta property="og:type" content="website">
  <meta property="og:title" content="Blog de Ginecología y Materno Fetal GDL | Dra. Odette">
  <meta property="og:description" content="Guías médicas de ginecología, chequeo anual, SOP, VPH y ultrasonido estructural en Guadalajara y Zapopan por la Dra. Odette Noyola.">
  <meta property="og:url" content="https://draodettenoyola.com/blog/">
  <meta property="og:image" content="https://draodettenoyola.com/img/dra-odette-noyola-ginecologa-guadalajara.jpg">
  <meta property="og:locale" content="es_MX">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="Blog de Ginecología y Materno Fetal GDL | Dra. Odette">
  <meta name="twitter:description" content="Guías clínicas de ginecología preventiva, SOP, miomas, VPH y diagnóstico prenatal en Guadalajara y Zapopan.">
  <meta name="twitter:image" content="https://draodettenoyola.com/img/dra-odette-noyola-ginecologa-guadalajara.jpg">
  <link rel="icon" type="image/svg+xml" href="../img/favicon.svg?v=${FAVICON_VERSION}">
  <link rel="icon" type="image/png" sizes="32x32" href="../img/favicon-32x32.png?v=${FAVICON_VERSION}">
  <link rel="shortcut icon" href="../favicon.ico?v=${FAVICON_VERSION}">
  <link rel="apple-touch-icon" sizes="180x180" href="../img/apple-touch-icon.png?v=${FAVICON_VERSION}">
  <meta name="theme-color" content="#094D49">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=EB+Garamond:wght@400;500;600&family=Inter:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@500;600;700;800&display=swap" rel="stylesheet">
  <script type="application/ld+json">
${indexSchema}
  </script>
  <style>
    :root {
      --bg: #FAF8F5;
      --surface-low: #F4F1EC;
      --surface: #FFFFFF;
      --border: rgba(22, 38, 36, 0.11);
      --border-fallback: #E5E1D8;
      --ink: #162624;
      --body-ink: #333F3C;
      --muted: #46524F;
      --teal-900: #094D49;
      --teal-800: #0B5E59;
      --teal-700: #0D6E69;
      --teal-600: #0D7A75;
      --teal-100: #E5F2F0;
      --teal-50: #F2F8F7;
      --rose-600: #A63C47;
      --rose-50: #FDF6F6;
      --wa-green: #12834A;
      --wa-green-hover: #0D693A;
      --font-editorial: 'EB Garamond', 'Cormorant Garamond', Georgia, serif;
      --font-heading: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;
      --font-body: 'Inter', system-ui, -apple-system, sans-serif;
    }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: var(--font-body); background: var(--bg); color: var(--body-ink); line-height: 1.7; overflow-x: clip; -webkit-font-smoothing: antialiased; }
    .blog-topbar { background: var(--teal-900); color: var(--teal-100); border-bottom: 1px solid rgba(255, 255, 255, 0.08); font-family: var(--font-heading); font-size: 0.76rem; font-weight: 500; letter-spacing: 0.01em; }
    .blog-topbar__inner { max-width: 1080px; margin: 0 auto; padding: 0.42rem 1.5rem; display: flex; align-items: center; justify-content: space-between; gap: 0.4rem 1rem; flex-wrap: wrap; }
    .blog-topbar__phone { color: #FFFFFF; text-decoration: none; font-weight: 600; white-space: nowrap; font-variant-numeric: tabular-nums; transition: opacity 0.15s ease; }
    .blog-topbar__phone:hover { opacity: 0.88; text-decoration: underline; }
    .blog-header { background: rgba(250, 248, 245, 0.96); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); border-bottom: 1px solid var(--border); padding: 0.85rem 0; position: sticky; top: 0; z-index: 100; }
    .blog-header__inner { max-width: 1080px; margin: 0 auto; padding: 0 1.5rem; display: flex; align-items: center; justify-content: space-between; gap: 0.75rem 1.25rem; flex-wrap: wrap; }
    .blog-header__nav { display: flex; align-items: center; gap: 0.4rem 1.15rem; flex-wrap: wrap; }
    .blog-header__back { color: var(--ink); text-decoration: none; font-family: var(--font-heading); font-weight: 600; font-size: 0.86rem; letter-spacing: -0.005em; transition: color 0.15s ease; }
    .blog-header__back:hover { color: var(--teal-700); }
    .blog-header__cta { background: var(--wa-green); color: #FFFFFF; text-decoration: none; font-family: var(--font-heading); font-weight: 700; font-size: 0.84rem; padding: 0.56rem 1.1rem; border-radius: 10px; white-space: nowrap; box-shadow: 0 4px 12px rgba(18, 131, 74, 0.22); transition: background 0.15s ease, transform 0.15s ease, box-shadow 0.15s ease; }
    .blog-header__cta:hover { background: var(--wa-green-hover); transform: translateY(-1px); box-shadow: 0 6px 16px rgba(18, 131, 74, 0.28); }
    .blog-index { max-width: 1080px; margin: 3rem auto 4.25rem; padding: 0 1.5rem; }
    .blog-index__kicker { display: inline-block; font-family: var(--font-heading); font-size: 0.74rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.12em; color: var(--teal-700); margin-bottom: 0.65rem; }
    .blog-index__title { font-family: var(--font-editorial); font-size: clamp(2rem, 4.2vw, 2.85rem); font-weight: 500; line-height: 1.14; letter-spacing: -0.015em; color: var(--teal-900); margin-bottom: 0.75rem; max-width: 780px; }
    .blog-index__subtitle { color: var(--muted); font-size: 1.02rem; line-height: 1.65; margin-bottom: 2.5rem; max-width: 720px; }
    .blog-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(310px, 1fr)); gap: 1.5rem; }
    .blog-card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; overflow: hidden; box-shadow: 0 2px 12px rgba(9, 77, 73, 0.04); transition: transform 0.25s ease, box-shadow 0.25s ease, border-color 0.25s ease; display: flex; flex-direction: column; }
    .blog-card:hover { transform: translateY(-4px); box-shadow: 0 16px 36px -14px rgba(9, 77, 73, 0.14); border-color: rgba(13, 122, 117, 0.35); }
    .blog-card__link { text-decoration: none; color: inherit; display: flex; flex-direction: column; height: 100%; }
    .blog-card__media { overflow: hidden; background: var(--surface-low); border-bottom: 1px solid var(--border); }
    .blog-card__img { width: 100%; height: 220px; object-fit: cover; object-position: center 20%; display: block; transition: transform 0.4s ease; }
    .blog-card__img--portrait { object-position: center 8%; }
    .blog-card:hover .blog-card__img { transform: scale(1.03); }
    .blog-card__body { padding: 1.35rem 1.4rem 1.45rem; display: flex; flex-direction: column; flex: 1; }
    .blog-card__date { color: var(--teal-700); font-family: var(--font-heading); font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.07em; }
    .blog-card__title { font-family: var(--font-editorial); font-size: 1.38rem; font-weight: 500; margin: 0.45rem 0 0.55rem; line-height: 1.24; color: var(--teal-900); }
    .blog-card__excerpt { color: var(--muted); font-size: 0.9rem; line-height: 1.58; margin-bottom: 0.95rem; flex: 1; }
    .blog-card__tags { display: flex; gap: 0.4rem; flex-wrap: wrap; margin-bottom: 0.95rem; }
    .blog-tag { background: var(--teal-50); color: var(--teal-900); border: 1px solid var(--border); padding: 0.2rem 0.62rem; border-radius: 999px; font-family: var(--font-heading); font-size: 0.73rem; font-weight: 600; }
    .blog-card__read { color: var(--teal-700); font-family: var(--font-heading); font-weight: 600; font-size: 0.88rem; }
    .blog-card:hover .blog-card__read { color: var(--teal-900); }
    .blog-footer { background: var(--teal-900); color: var(--teal-100); border-top: 1px solid rgba(255, 255, 255, 0.08); padding: 2.25rem 0; text-align: center; font-size: 0.88rem; line-height: 1.65; }
    .blog-footer__inner { max-width: 1080px; margin: 0 auto; padding: 0 1.5rem; }
    .blog-footer a { color: #FFFFFF; text-decoration: underline; text-underline-offset: 3px; text-decoration-color: rgba(255, 255, 255, 0.45); font-weight: 600; }
    .blog-footer a:hover { text-decoration-color: #FFFFFF; }
    .blog-footer__meta { margin-top: 0.55rem; font-size: 0.78rem; color: rgba(229, 242, 240, 0.82); }
    .mobile-sticky-cta { display: none; }
    @media (max-width: 768px) {
      body { padding-bottom: calc(68px + env(safe-area-inset-bottom, 0px)); }
      .blog-topbar__inner { padding: 0.4rem 1rem; font-size: 0.72rem; line-height: 1.4; }
      .blog-header { padding: 0.65rem 0; }
      .blog-header__inner { padding: 0 1rem; gap: 0.5rem 0.75rem; }
      .blog-header__nav { gap: 0.35rem 0.8rem; }
      .blog-header__back { font-size: 0.82rem; }
      .blog-header__cta { font-size: 0.8rem; padding: 0.48rem 0.88rem; }
      .blog-index { margin: 1.75rem auto 3rem; padding: 0 1rem; }
      .blog-grid { grid-template-columns: 1fr; gap: 1.25rem; }
      .mobile-sticky-cta {
        display: grid; grid-template-columns: 1.2fr 1fr 1fr; gap: 6px;
        position: fixed; left: 0; right: 0; bottom: 0; z-index: 1001;
        background: rgba(250, 248, 245, 0.98); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
        border-top: 1px solid var(--border); box-shadow: 0 -6px 20px rgba(9, 77, 73, 0.08);
        padding: 8px 8px calc(8px + env(safe-area-inset-bottom, 0px));
      }
      .mobile-sticky-cta a {
        display: inline-flex; align-items: center; justify-content: center; gap: 0.3rem;
        min-height: 44px; min-width: 0; padding: 8px 6px; border-radius: 10px;
        font-family: var(--font-heading); font-size: 0.78rem; font-weight: 700;
        text-decoration: none; white-space: nowrap;
      }
      .mobile-sticky-cta a.cta-wa { background: var(--wa-green); color: #FFFFFF; }
      .mobile-sticky-cta a.cta-call { background: var(--teal-900); color: #FFFFFF; }
      .mobile-sticky-cta a.cta-map { background: var(--surface); color: var(--teal-900); border: 1px solid var(--border); }
    }
  </style>
</head>
<body>
  <div class="blog-topbar">
    <div class="blog-topbar__inner">
      <span class="blog-topbar__hours">L–V 3:00–8:00 p.m. · Sáb 9:00–2:00 p.m. · Chapalita Oriente, Guadalajara</span>
      <a href="tel:+523327905726" class="blog-topbar__phone" aria-label="Llamar al consultorio 33 2790 5726">Tel. 33 2790 5726</a>
    </div>
  </div>
  <header class="blog-header">
    <div class="blog-header__inner">
      <nav class="blog-header__nav" aria-label="Navegación principal">
        <a href="/" class="blog-header__back">← Inicio</a>
        <a href="/chequeo-ginecologico-guadalajara.html" class="blog-header__back">Chequeo $1,400</a>
        <a href="/consulta-ginecologica-guadalajara.html" class="blog-header__back">Consulta $1,000</a>
        <a href="/ultrasonido-estructural.html" class="blog-header__back">Ultrasonido Estructural</a>
      </nav>
      <a href="https://wa.me/523327905726?text=Hola%20Dra.%20Odette%2C%20quisiera%20agendar%20una%20cita%20en%20Chapalita." class="blog-header__cta" target="_blank" rel="noopener noreferrer">Agendar Cita</a>
    </div>
  </header>
  <main class="blog-index">
    <span class="blog-index__kicker">Guías Clínicas · Medicina Basada en Evidencia</span>
    <h1 class="blog-index__title">Blog de Ginecología y Medicina Materno Fetal en Guadalajara y Zapopan</h1>
    <p class="blog-index__subtitle">Guías clínicas elaboradas por la Dra. Giselle Odette Noyola Landázuri (CMGO · FMF) sobre salud femenina, chequeo preventivo, control prenatal y diagnóstico fetal en Chapalita Oriente.</p>
    <div class="blog-grid">
      {{blogCards}}
    </div>
  </main>
  <footer class="blog-footer">
    <div class="blog-footer__inner">
      <p>Dra. Giselle Odette Noyola Landázuri · Av. Niño Obrero 1538, Chapalita Oriente, Zapopan / Guadalajara · <a href="https://wa.me/523327905726?text=Hola%20Dra.%20Odette%2C%20quisiera%20agendar%20una%20cita%20en%20Chapalita." target="_blank" rel="noopener noreferrer">Agendar Cita</a> · <a href="/aviso-de-privacidad.html">Aviso de Privacidad</a></p>
      <p class="blog-footer__meta">L–V 15:00–20:00 · Sáb 09:00–14:00 · Tel. <a href="tel:+523327905726">33 2790 5726</a> · Céd. Prof. 13408368 · Esp. 14815515 · Subesp. MMF 15692501</p>
    </div>
  </footer>
  <nav class="mobile-sticky-cta" aria-label="Acciones rápidas de cita">
    <a href="https://wa.me/523327905726?text=Hola%20Dra.%20Odette%2C%20quisiera%20agendar%20una%20cita%20en%20Chapalita." class="cta-wa" target="_blank" rel="noopener noreferrer">💬 WhatsApp</a>
    <a href="tel:+523327905726" class="cta-call">📞 Llamar</a>
    <a href="https://maps.app.goo.gl/hC2AvsH8k1GJ1PmG7" class="cta-map" target="_blank" rel="noopener noreferrer">📍 Cómo llegar</a>
  </nav>
  <script src="../js/main.js?v=${ASSET_VERSION}" defer></script>
</body>
</html>`;
}

module.exports = router;
module.exports.generateStaticPost = generateStaticPost;
module.exports.generateBlogIndex = generateBlogIndex;
module.exports.readPosts = readPosts;
