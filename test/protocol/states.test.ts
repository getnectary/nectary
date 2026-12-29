import { describe, expect, it } from 'vitest';
import {
  DEADLINE_EVENT,
  JOB_EVENTS,
  JOB_STATES,
  SETTLED_STATES,
  isSettled,
  transition,
  type JobEvent,
  type JobState,
} from '../../src/protocol/index.ts';

function cell(state: JobState, event: JobEvent): string {
  const outcome = transition(state, event);
  return outcome.ok ? outcome.state : `! ${outcome.code}`;
}

function walk(start: JobState, events: JobEvent[]): JobState {
  return events.reduce<JobState>((state, event) => {
    const outcome = transition(state, event);
    if (!outcome.ok) throw new Error(`${state} + ${event} → ${outcome.code}`);
    return outcome.state;
  }, start);
}

describe('job state table', () => {
  // The whole table, on purpose. If this snapshot changes, the protocol changed.
  it('answers every (state, event) pair exactly like this', () => {
    const table = JOB_STATES.map(
      (state) => `${state}\n${JOB_EVENTS.map((event) => `  ${event.padEnd(22)} ${cell(state, event)}`).join('\n')}`,
    ).join('\n');
    expect(`\n${table}\n`).toMatchInlineSnapshot(`
      "
      queued
        claim                  leased
        started                ! lease_expired
        result_done            ! lease_expired
        result_failed          ! lease_expired
        result_refused_retry   ! lease_expired
        result_refused_final   ! lease_expired
        lease_expired_retry    ! state_conflict
        lease_expired_final    ! state_conflict
        followup               ! state_conflict
        cancel                 cancelled
        queue_expired          expired
        close                  ! state_conflict
      leased
        claim                  ! state_conflict
        started                running
        result_done            done
        result_failed          failed
        result_refused_retry   queued
        result_refused_final   failed
        lease_expired_retry    queued
        lease_expired_final    lost
        followup               ! state_conflict
        cancel                 cancelled
        queue_expired          ! state_conflict
        close                  ! state_conflict
      running
        claim                  ! state_conflict
        started                running
        result_done            done
        result_failed          failed
        result_refused_retry   queued
        result_refused_final   failed
        lease_expired_retry    queued
        lease_expired_final    lost
        followup               ! state_conflict
        cancel                 cancelled
        queue_expired          ! state_conflict
        close                  ! state_conflict
      done
        claim                  ! state_conflict
        started                ! state_conflict
        result_done            ! state_conflict
        result_failed          ! state_conflict
        result_refused_retry   ! state_conflict
        result_refused_final   ! state_conflict
        lease_expired_retry    ! state_conflict
        lease_expired_final    ! state_conflict
        followup               leased
        cancel                 ! state_conflict
        queue_expired          ! state_conflict
        close                  closed
      failed
        claim                  ! state_conflict
        started                ! state_conflict
        result_done            ! state_conflict
        result_failed          ! state_conflict
        result_refused_retry   ! state_conflict
        result_refused_final   ! state_conflict
        lease_expired_retry    ! state_conflict
        lease_expired_final    ! state_conflict
        followup               leased
        cancel                 ! state_conflict
        queue_expired          ! state_conflict
        close                  closed
      lost
        claim                  ! state_conflict
        started                ! lease_expired
        result_done            done
        result_failed          failed
        result_refused_retry   ! lease_expired
        result_refused_final   failed
        lease_expired_retry    ! state_conflict
        lease_expired_final    ! state_conflict
        followup               ! state_conflict
        cancel                 ! state_conflict
        queue_expired          ! state_conflict
        close                  closed
      expired
        claim                  ! state_conflict
        started                ! state_conflict
        result_done            ! state_conflict
        result_failed          ! state_conflict
        result_refused_retry   ! state_conflict
        result_refused_final   ! state_conflict
        lease_expired_retry    ! state_conflict
        lease_expired_final    ! state_conflict
        followup               ! state_conflict
        cancel                 ! state_conflict
        queue_expired          expired
        close                  closed
      cancelled
        claim                  ! state_conflict
        started                ! lease_expired
        result_done            ! lease_expired
        result_failed          ! lease_expired
        result_refused_retry   ! lease_expired
        result_refused_final   ! lease_expired
        lease_expired_retry    ! state_conflict
        lease_expired_final    ! state_conflict
        followup               ! state_conflict
        cancel                 cancelled
        queue_expired          ! state_conflict
        close                  closed
      closed
        claim                  ! state_conflict
        started                ! state_conflict
        result_done            ! state_conflict
        result_failed          ! state_conflict
        result_refused_retry   ! state_conflict
        result_refused_final   ! state_conflict
        lease_expired_retry    ! state_conflict
        lease_expired_final    ! state_conflict
        followup               ! state_conflict
        cancel                 ! state_conflict
        queue_expired          ! state_conflict
        close                  closed
      "
    `);
  });

  it('is pure: the same question always gets the same answer', () => {
    for (const state of JOB_STATES) {
      for (const event of JOB_EVENTS) {
        expect(transition(state, event)).toEqual(transition(state, event));
      }
    }
  });

  it('never leaves the list of known states', () => {
    for (const state of JOB_STATES) {
      for (const event of JOB_EVENTS) {
        const outcome = transition(state, event);
        if (outcome.ok) expect(JOB_STATES).toContain(outcome.state);
      }
    }
  });
});

describe('no job can stay stuck', () => {
  const waiting = JOB_STATES.filter((state) => !isSettled(state));

  it('has a deadline for every state that waits for something', () => {
    expect(Object.keys(DEADLINE_EVENT).sort()).toEqual([...waiting].sort());
  });

  it.each(waiting)('%s settles when its deadline fires', (state) => {
    const event = DEADLINE_EVENT[state as keyof typeof DEADLINE_EVENT];
    expect(isSettled(walk(state, [event]))).toBe(true);
  });

  it('settles from any waiting state even if retries keep sending it back to the queue', () => {
    expect(walk('running', ['lease_expired_retry', 'claim', 'lease_expired_retry', 'queue_expired'])).toBe('expired');
  });

  it.each(SETTLED_STATES)('%s can always be closed', (state) => {
    expect(walk(state, ['close'])).toBe('closed');
  });

  it.each(waiting)('%s cannot be closed without cancelling first', (state) => {
    expect(cell(state, 'close')).toBe('! state_conflict');
    expect(walk(state, ['cancel', 'close'])).toBe('closed');
  });
});

describe('repeated messages do no harm', () => {
  it.each<[JobState, JobEvent]>([
    ['running', 'started'],
    ['cancelled', 'cancel'],
    ['expired', 'queue_expired'],
    ['closed', 'close'],
  ])('%s + %s stays where it is', (state, event) => {
    expect(cell(state, event)).toBe(state);
  });
});

describe('life stories', () => {
  it('the plain one', () => {
    expect(walk('queued', ['claim', 'started', 'result_done', 'close'])).toBe('closed');
  });

  it('a follow-up reopens a done job on the same worker', () => {
    expect(walk('queued', ['claim', 'started', 'result_done', 'followup', 'started', 'result_done'])).toBe('done');
  });

  it('a follow-up reopens a failed job on the same worker, as often as it fails', () => {
    expect(walk('queued', ['claim', 'started', 'result_failed', 'followup', 'started', 'result_failed', 'followup', 'result_done'])).toBe('done');
  });

  it('a lost worker sends the job to the next one', () => {
    expect(walk('queued', ['claim', 'started', 'lease_expired_retry', 'claim', 'started', 'result_done'])).toBe('done');
  });

  it('a refusal sends the job to the next worker', () => {
    expect(walk('queued', ['claim', 'result_refused_retry', 'claim', 'started', 'result_failed'])).toBe('failed');
  });

  it('a result that arrives after the job was given up for lost is still accepted', () => {
    expect(walk('running', ['lease_expired_final', 'result_done'])).toBe('done');
  });

  it('a worker that lost the lease is told so', () => {
    const requeued = walk('running', ['lease_expired_retry']);
    expect(cell(requeued, 'result_done')).toBe('! lease_expired');
    expect(cell(requeued, 'started')).toBe('! lease_expired');
  });

  it('a result for a cancelled job is refused', () => {
    expect(cell(walk('running', ['cancel']), 'result_done')).toBe('! lease_expired');
  });

  it('nothing reopens a closed job', () => {
    for (const event of JOB_EVENTS) {
      if (event !== 'close') expect(cell('closed', event)).toBe('! state_conflict');
    }
  });
});
