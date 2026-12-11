'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildArtifactCapabilityContext,
  hasCapability,
  routeArtifactCapabilities,
} = require('../coding/capability-router');

test('routes frontend visual tasks without matching backend design prompts', () => {
  const routed = routeArtifactCapabilities({
    prompt: 'Improve the responsive UX for public/index.html and capture screenshots',
    taskFileHints: ['public/index.html'],
  });
  assert.equal(hasCapability(routed, 'frontend_design'), true);

  const backend = routeArtifactCapabilities({
    prompt: 'Design the SQL schema and API protocol for events',
    taskFileHints: ['server/db.js'],
  });
  assert.equal(hasCapability(backend, 'frontend_design'), false);
});

test('routes PDF generation separately from PDF ingestion', () => {
  const generation = routeArtifactCapabilities({
    prompt: 'Create a polished PDF from docs/report.md',
    taskFileHints: ['docs/report.md'],
  });
  assert.equal(hasCapability(generation, 'pdf_document'), true);
  assert.equal(hasCapability(generation, 'pdf_ingestion'), false);

  const ingestion = routeArtifactCapabilities({
    prompt: 'Summarize this PDF and extract the key pages',
    taskFileHints: ['inputs/tree-assessment.pdf'],
  });
  assert.equal(hasCapability(ingestion, 'pdf_ingestion'), true);
  assert.equal(hasCapability(ingestion, 'pdf_document'), false);
});

test('artifact capability context includes tools and completion gates', () => {
  const routed = routeArtifactCapabilities({
    prompt: 'Make a PDF and verify it',
  });
  const context = buildArtifactCapabilityContext(routed);

  assert.match(context, /Artifact Capability Routes/);
  assert.match(context, /make_pdf/);
  assert.match(context, /document_artifact_verified/);
  assert.match(context, /pdf\.page_preview/);
});

test('routes "open X in this browser" to owner_browser, not frontend_design', () => {
  const typo = routeArtifactCapabilities({
    prompt: 'open google.com website in this browswer',
  });
  assert.equal(hasCapability(typo, 'owner_browser'), true);
  assert.equal(hasCapability(typo, 'frontend_design'), false);

  const chrome = routeArtifactCapabilities({
    prompt: 'go to github.com in my chrome',
  });
  assert.equal(hasCapability(chrome, 'owner_browser'), true);
  assert.equal(hasCapability(chrome, 'frontend_design'), false);
});

test('owner_browser routing renders a manifest with no gate and no required artifacts', () => {
  const routed = routeArtifactCapabilities({
    prompt: 'open google.com website in this browswer',
  });
  const context = buildArtifactCapabilityContext(routed);

  assert.match(context, /new_page/);
  assert.doesNotMatch(context, /null/);
  assert.doesNotMatch(context, /undefined/);
});

test('keeps frontend and PDF routes when no browser intent is present', () => {
  const landing = routeArtifactCapabilities({
    prompt: 'build a landing page website for my bakery',
  });
  assert.equal(hasCapability(landing, 'frontend_design'), true);
  assert.equal(hasCapability(landing, 'owner_browser'), false);

  const pdf = routeArtifactCapabilities({
    prompt: 'open the PDF and summarise it',
  });
  assert.equal(hasCapability(pdf, 'owner_browser'), false);
  assert.equal(hasCapability(pdf, 'pdf_ingestion'), true);
});
