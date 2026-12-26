import test from 'node:test';
import assert from 'node:assert/strict';
import { menuPhotoLookupSlug } from './dashboard-menu-matches';

test('menu photo lookup strips safe descriptors from vegetarian dishes', () => {
  assert.equal(menuPhotoLookupSlug('Crispy Corn', true), 'corn');
});

test('menu photo lookup uses approved canonical aliases', () => {
  assert.equal(menuPhotoLookupSlug('Paneer Makhani', true), 'paneer-butter-masala');
  assert.equal(menuPhotoLookupSlug('Dal Tadka (Full)', true), 'dal-tadka');
});

test('menu photo lookup rejects dietary conflicts', () => {
  assert.equal(menuPhotoLookupSlug('Paneer Butter Masala', false), null);
  assert.equal(menuPhotoLookupSlug('Butter Chicken', true), null);
});

test('menu photo lookup does not turn fuzzy chicken burger matches into Butter Chicken', () => {
  assert.equal(menuPhotoLookupSlug('Burger (Chicken)', false), 'burger-chicken');
});
