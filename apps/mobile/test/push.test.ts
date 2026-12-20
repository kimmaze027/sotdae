/// <reference types="node" />
// Notification mutes, what each host is told, and where a tapped notification leads.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EMPTY_PREFS,
  MAX_MUTED_SESSIONS,
  forgetHost,
  fromPairedHost,
  isSessionMuted,
  notificationTarget,
  parsePrefs,
  pruneSessions,
  setHostMuted,
  setSessionMuted,
  settingsFor,
} from '../src/pushPrefs.ts';

test('each host is told its own mutes, with the token or without one', () => {
  let prefs = setHostMuted(EMPTY_PREFS, 'h1', true);
  prefs = setSessionMuted(prefs, 'h2', 's1', true);
  prefs = setSessionMuted(prefs, 'h2', 's2', true);
  assert.deepEqual(settingsFor(prefs, 'h1', 'tok'), { token: { service: 'expo', token: 'tok' }, muted: true, mutedSessions: [] });
  assert.deepEqual(settingsFor(prefs, 'h2', 'tok'), { token: { service: 'expo', token: 'tok' }, muted: false, mutedSessions: ['s1', 's2'] });
  // Permission denied or push not set up: hosts are told not to push at all.
  assert.deepEqual(settingsFor(prefs, 'h3', null), { token: null, muted: false, mutedSessions: [] });

  prefs = setSessionMuted(prefs, 'h2', 's1', false);
  prefs = setHostMuted(prefs, 'h1', false);
  assert.deepEqual(prefs, { mutedHosts: [], mutedSessions: { h2: ['s2'] } });
  // Muting twice does not duplicate.
  assert.deepEqual(setSessionMuted(prefs, 'h2', 's2', true), prefs);
  assert.deepEqual(setHostMuted(setHostMuted(prefs, 'h1', true), 'h1', true).mutedHosts, ['h1']);
});

test('mutes stay within the protocol limit and follow the sessions the host still has', () => {
  let prefs = EMPTY_PREFS;
  for (let i = 0; i <= MAX_MUTED_SESSIONS; i++) prefs = setSessionMuted(prefs, 'h', `s${i}`, true);
  const muted = prefs.mutedSessions.h!;
  assert.equal(muted.length, MAX_MUTED_SESSIONS);
  assert.ok(!isSessionMuted(prefs, 'h', 's0'), 'the oldest mute goes first');
  assert.ok(isSessionMuted(prefs, 'h', `s${MAX_MUTED_SESSIONS}`));

  prefs = pruneSessions(prefs, 'h', ['s5', 's6', 'other']);
  assert.deepEqual(prefs.mutedSessions, { h: ['s5', 's6'] });
  // Nothing to drop: the same object, so nothing is saved or sent again.
  assert.equal(pruneSessions(prefs, 'h', ['s5', 's6']), prefs);
  assert.equal(pruneSessions(prefs, 'unknown', []), prefs);
  assert.deepEqual(pruneSessions(prefs, 'h', []).mutedSessions, {});
});

test('forgetting a host drops its mutes and leaves the others', () => {
  let prefs = setHostMuted(EMPTY_PREFS, 'a', true);
  prefs = setSessionMuted(prefs, 'a', 's1', true);
  prefs = setSessionMuted(prefs, 'b', 's2', true);
  assert.deepEqual(forgetHost(prefs, 'a'), { mutedHosts: [], mutedSessions: { b: ['s2'] } });
});

test('stored preferences that are missing or damaged count as nothing muted', () => {
  assert.deepEqual(parsePrefs(null), EMPTY_PREFS);
  assert.deepEqual(parsePrefs('{'), EMPTY_PREFS);
  assert.deepEqual(parsePrefs('[]'), EMPTY_PREFS);
  assert.deepEqual(
    parsePrefs(JSON.stringify({ mutedHosts: ['h', 3], mutedSessions: { h: ['ok', 'bad id', 7], x: 'nope' } })),
    { mutedHosts: ['h'], mutedSessions: { h: ['ok'] } },
  );
  const prefs = setSessionMuted(setHostMuted(EMPTY_PREFS, 'h', true), 'h', 's', true);
  assert.deepEqual(parsePrefs(JSON.stringify(prefs)), prefs);
});

test('a tapped notification opens a session only on a paired host', () => {
  const paired = ['host-a'];
  assert.deepEqual(notificationTarget({ type: 'approval', hostId: 'host-a', sessionId: 'abc_-1' }, paired), { hostId: 'host-a', sessionId: 'abc_-1' });
  assert.equal(notificationTarget({ type: 'approval', hostId: 'host-b', sessionId: 'abc' }, paired), null);
  assert.equal(notificationTarget({ hostId: 'host-a', sessionId: '../x' }, paired), null);
  assert.equal(notificationTarget({ hostId: 'host-a' }, paired), null);
  assert.equal(notificationTarget(null, paired), null);
  assert.equal(notificationTarget('host-a', paired), null);
});

test('a notification from a host that is not paired here, such as a forgotten one, is not shown', () => {
  const paired = (hostId: string) => hostId === 'host-a';
  assert.equal(fromPairedHost({ type: 'approval', hostId: 'host-a', sessionId: 's' }, paired), true);
  assert.equal(fromPairedHost({ type: 'approval', hostId: 'host-b', sessionId: 's' }, paired), false);
  assert.equal(fromPairedHost({ hostId: 7 }, paired), false);
  assert.equal(fromPairedHost(undefined, paired), false);
});
