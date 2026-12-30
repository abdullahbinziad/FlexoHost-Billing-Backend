import crypto from 'crypto';
import type { ClientSession } from 'mongoose';
import config from '../../config';
import { nextAttemptAfter } from '../../utils/backoff';
import logger from '../../utils/logger';
import DomainEvent, { DomainEventStatus, DomainEventType, IDomainEvent } from './domain-event.model';

type Handler = (event: IDomainEvent) => Promise<unknown>;

const MAX_ATTEMPTS = 10;
/** A process that died in the middle of an event leaves its lock behind; take it over after this. */
const STALE_LOCK_MS = 10 * 60 * 1000;

/**
 * Transactional outbox. `publish` saves the event in the same transaction as the change it
 * describes, so a crash cannot lose the follow-up work. Handlers can run more than once and
 * must be safe to repeat.
 */
class EventBus {
    private handlers = new Map<DomainEventType, Array<{ name: string; run: Handler }>>();
    private onDead?: (event: IDomainEvent) => void;
    private timer?: NodeJS.Timeout;
    private draining?: Promise<number>;

    on(type: DomainEventType, name: string, run: Handler): void {
        const list = this.handlers.get(type) ?? [];
        if (list.some((handler) => handler.name === name)) throw new Error(`Duplicate handler ${name} for ${type}`);
        this.handlers.set(type, [...list, { name, run }]);
    }

    setDeadHandler(run: (event: IDomainEvent) => void): void {
        this.onDead = run;
    }

    async publish(type: DomainEventType, aggregateId: unknown, payload: Record<string, any>, session: ClientSession): Promise<void> {
        await DomainEvent.create([{ type, aggregateId: String(aggregateId), payload }], { session });
    }

    /** Process waiting events soon, without making the caller wait. Does nothing where jobs are switched off. */
    kick(): void {
        if (!this.timer) return;
        setImmediate(() => this.drain().catch((error) => logger.error(`[Events] ${error?.message || error}`)));
    }

    start(): void {
        if (this.timer) return;
        const tick = () => this.drain().catch((error) => logger.error(`[Events] ${error?.message || error}`));
        this.timer = setInterval(tick, config.jobs.eventPollMs);
        void tick();
    }

    async stop(): Promise<void> {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
        await this.draining?.catch(() => undefined);
    }

    /** Process every event that is ready. Returns how many were picked up. */
    async drain(): Promise<number> {
        if (this.draining) return this.draining;
        this.draining = (async () => {
            let count = 0;
            for (let event = await this.claim(); event; event = await this.claim()) {
                await this.process(event);
                count += 1;
            }
            return count;
        })();
        try {
            return await this.draining;
        } finally {
            this.draining = undefined;
        }
    }

    async retry(eventId: string): Promise<IDomainEvent | null> {
        const event = await DomainEvent.findOneAndUpdate(
            { _id: eventId, status: { $in: [DomainEventStatus.DEAD, DomainEventStatus.PENDING] } },
            { $set: { status: DomainEventStatus.PENDING, attempts: 0, nextAttemptAt: new Date() } },
            { new: true }
        );
        this.kick();
        return event;
    }

    private claim(): Promise<IDomainEvent | null> {
        const now = new Date();
        return DomainEvent.findOneAndUpdate(
            {
                $or: [
                    { status: DomainEventStatus.PENDING, nextAttemptAt: { $lte: now } },
                    { status: DomainEventStatus.PROCESSING, lockedAt: { $lt: new Date(now.getTime() - STALE_LOCK_MS) } },
                ],
            },
            {
                $set: { status: DomainEventStatus.PROCESSING, lockedAt: now, lockOwner: crypto.randomUUID() },
                $inc: { attempts: 1 },
            },
            { new: true, sort: { nextAttemptAt: 1, _id: 1 } }
        ).exec();
    }

    private async process(event: IDomainEvent): Promise<void> {
        const mine = { _id: event._id, lockOwner: event.lockOwner };
        const errors: string[] = [];

        // One failing handler must not hold back the others.
        for (const handler of this.handlers.get(event.type) ?? []) {
            if (event.completedHandlers.includes(handler.name)) continue;
            try {
                await handler.run(event);
                await DomainEvent.updateOne(mine, { $addToSet: { completedHandlers: handler.name }, $set: { lockedAt: new Date() } });
            } catch (error: any) {
                errors.push(`${handler.name}: ${error?.message || error}`);
                logger.error(`[Events] ${event.type} ${event.aggregateId} ${handler.name} failed: ${error?.message || error}`);
            }
        }

        const unlock = { lockedAt: 1, lockOwner: 1 };
        if (errors.length === 0) {
            await DomainEvent.updateOne(mine, {
                $set: { status: DomainEventStatus.DONE, completedAt: new Date() },
                $unset: { ...unlock, lastError: 1 },
            });
            return;
        }

        const dead = event.attempts >= MAX_ATTEMPTS;
        event.lastError = errors.join('; ').slice(0, 2000);
        await DomainEvent.updateOne(mine, {
            $set: {
                status: dead ? DomainEventStatus.DEAD : DomainEventStatus.PENDING,
                nextAttemptAt: nextAttemptAfter(event.attempts),
                lastError: event.lastError,
            },
            $unset: unlock,
        });
        if (dead) this.onDead?.(event);
    }
}

export const eventBus = new EventBus();
