/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ImageAsset } from '../images/types.js';
import { fullDishPrompt } from '../images/dish-prompt.js';
import { parseDatasetTargetImport } from './dataset-target-import.js';
import { checkPriorities, dishLookup } from '../client/priority-check.js';
import { priorityItems } from './priority-inventory.js';

test('menu CSV imports retain veg and non-veg values from both supported columns', () => {
  const rows = parseDatasetTargetImport([
    'item_id,item_name,region,menu_category,diet_type,is_vegetarian,description',
    'FD0001,Dal makhani,North,Main Course,Veg,Yes,Slow cooked lentils',
    'FD0002,Chicken tikka,North,Starter,Non-veg,No,Grilled chicken',
  ].join('\n'));

  assert.equal(rows.length, 2);
  assert.equal(rows[0].dietary, 'veg');
  assert.equal(rows[1].dietary, 'non-veg');
  assert.equal(rows[1].sourceId, 'FD0002');
});

test('a fresh inventory read sees menu rows saved by another app instance', async () => {
  const dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'acropin-target-refresh-'));
  const originalDataDirectory = process.env.ACROPIN_DATA_DIR;
  process.env.ACROPIN_DATA_DIR = dataDirectory;

  try {
    const store = await import('../server/dataset-target-store.js');
    await store.withFreshTargetDataset(async () => {
      store.bulkImportTargets([
        { name: 'Dal makhani', category: 'Main Course', dietary: 'veg' },
      ]);
      await store.flushTargets();
    });

    const storedPath = path.join(dataDirectory, 'dataset-targets.json');
    const externalTarget = {
      id: 'target_chicken-tikka__starter__all-regions',
      name: 'Chicken Tikka',
      universalSlug: 'chicken-tikka',
      category: 'Starter',
      dietary: 'non-veg',
      createdAt: new Date().toISOString(),
    };
    const storedTargets = JSON.parse(await fs.readFile(storedPath, 'utf8')) as unknown[];
    await fs.writeFile(storedPath, JSON.stringify([...storedTargets, externalTarget]), 'utf8');

    const refreshedTargets = await store.withFreshTargetDataset(() => store.getAllTargetItems());
    assert.deepEqual(refreshedTargets.map((item) => item.universalSlug), ['dal-makhani', 'chicken-tikka']);
    assert.equal(refreshedTargets[1].dietary, 'non-veg');

    const inventory = store.computeDatasetStatus([{
      id: 'asset-dal-makhani',
      universalName: 'dal-makhani',
      publicUrl: '/api/images/dal-makhani.webp',
      createdAt: new Date().toISOString(),
    } as unknown as ImageAsset]);
    const alreadyPublishedDish = inventory.rows.find((row) => row.universalSlug === 'dal-makhani');
    assert.equal(alreadyPublishedDish?.status, 'available');
    assert.equal(alreadyPublishedDish?.dietary, 'veg');
  } finally {
    if (originalDataDirectory === undefined) delete process.env.ACROPIN_DATA_DIR;
    else process.env.ACROPIN_DATA_DIR = originalDataDirectory;
    await fs.rm(dataDirectory, { recursive: true, force: true });
  }
});

test('inventory prompts change only the literal food name and retain output constraints', () => {
  const prompt = fullDishPrompt('Masala Dosa');
  assert.ok(prompt.startsWith('Create a photorealistic restaurant menu photograph of the menu item "Masala Dosa".'));
  assert.ok(prompt.includes('OUTPUT: 960 × 960 pixels, JPG format, file size under 200 KB.'));
  assert.ok(prompt.endsWith('borders, people, hands or extra props.'));
  assert.ok(!prompt.includes('{{FOOD_NAME}}'));
  for (const name of ['Punjabi Thali', 'मसाला चाय', 'Burger $& Fries (2 pcs)']) {
    assert.equal(fullDishPrompt(name), prompt.replace('Masala Dosa', () => name));
  }
  assert.equal(fullDishPrompt('  '), '');
});

test('priority popup excludes completed, pending, queued and repeated dishes before submit', () => {
  const lookup = dishLookup([
    { name: 'Dal Fry', universalSlug: 'yellow-dal', status: 'available', dietary: 'veg' },
    { name: 'Rajma', universalSlug: 'rajma', status: 'in_review', dietary: 'veg' },
    { name: 'Dosa', universalSlug: 'dosa', status: 'missing', priority: 1, dietary: 'veg' },
    { name: 'Masala Dosa', universalSlug: 'masala-dosa', status: 'missing', dietary: 'veg' },
  ] as const);
  const all = checkPriorities('DAL   FRY\nyellow_dal\nRajma\nDosa', lookup);
  assert.equal(all.text, '');
  assert.deepEqual([...all.skipped.get('Photo already available')!], ['Dal Fry']);
  const mixed = checkPriorities('Dal Fry\nMasala_Dosa\nRoti\nROTI\nRoti (Large)', lookup);
  assert.equal(mixed.count, 3);
  assert.deepEqual(priorityItems(mixed.text, 'prepend').map(r => r.name), ['Masala Dosa', 'Roti', 'Roti (Large)']);
});

test('ambiguous names stay out of the queue and eligible spreadsheet metadata survives', () => {
  const lookup = dishLookup([
    { name: 'Curry', universalSlug: 'north-curry', status: 'missing', dietary: 'veg' },
    { name: 'Curry', universalSlug: 'south-curry', status: 'available', dietary: 'veg' },
  ] as const);
  const result = checkPriorities('item_name,item_id,region,category,description\nCurry,1,North,Main,\nTea,2,South,Drinks,"Hot, ""strong"""', lookup);
  assert.equal(result.count, 1);
  assert.ok(result.skipped.get('Check dish match')?.has('Curry'));
  assert.equal(checkPriorities('north-curry', lookup).text, '');
  assert.equal(checkPriorities('item_name,region\nDosa,North\nDosa,South', lookup).text, '');
  assert.deepEqual(parseDatasetTargetImport(result.text), [
    { name: 'Tea', sourceId: '2', dietary: 'unknown', region: 'South', category: 'Drinks', notes: 'Hot, "strong"' },
  ]);
});
