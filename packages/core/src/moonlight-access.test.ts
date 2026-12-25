import assert from 'node:assert/strict';
import test from 'node:test';
import { isMoonlightModelAllowed } from './moonlight-access';

test('MoonLight key model access supports group authorization and both list modes', () => {
	assert.equal(isMoonlightModelAllowed('all', [], 'vendor:model', false), false);
	assert.equal(isMoonlightModelAllowed('allowlist', ['vendor:model'], 'vendor:model', true), true);
	assert.equal(isMoonlightModelAllowed('denylist', ['vendor:model'], 'vendor:model', true), false);
	assert.equal(isMoonlightModelAllowed('allowlist', [], 'a', true), false);
	assert.equal(isMoonlightModelAllowed('denylist', [], 'a', true), true);
	assert.equal(isMoonlightModelAllowed('all', ['a'], 'a', true), true);
});
