import { db } from '$lib/db';
import { registerUndoable, Undoable } from '$lib/undo';
import {
  query,
  type Node,
  type Actor,
  type Localization,
  TABLE_NODES,
  TABLE_LOCALIZATIONS,
  TABLE_ACTORS,
  DB_DEFAULT_ACTOR_ID,
  type ActorGender,
  checkActorDeletable,
  checkActorColor,
  checkActorGender,
} from '@gamescript/shared';
import { bringUpToDate } from './crud-rules.js';
import { requireConfirmed, type Confirmed } from './crud-common.js';
import { updateRowsTracked } from './crud-common.js';

// Helper to delete an actor and reassign its nodes to the default actor
async function deleteInternal(actorId: number): Promise<void> {
  await db.transaction(async (tx) => {
    const actor = await db.selectById<Actor>(TABLE_ACTORS, actorId, tx);
    if (!actor) throw new Error(`Actor ${actorId} not found`);

    // Reassign nodes to default actor
    const nodesUsingActor = await db.select<Node>(
      TABLE_NODES,
      query<Node>().where('actor').eq(actorId).build(),
      tx
    );
    for (const node of nodesUsingActor) {
      await db.updatePartial<Node>(TABLE_NODES, node.id, { actor: DB_DEFAULT_ACTOR_ID }, tx);
    }

    // SET NULL subject_actor references on localizations (no SQL FK — CRUD-enforced)
    const localizationsReferencingActor = await db.select<Localization>(
      TABLE_LOCALIZATIONS,
      query<Localization>().where('subject_actor').eq(actorId).build(),
      tx
    );
    for (const loc of localizationsReferencingActor) {
      await db.updatePartial<Localization>(TABLE_LOCALIZATIONS, loc.id, { subject_actor: null }, tx);
    }

    // Delete actor
    await db.delete(TABLE_ACTORS, actorId, tx);

    // Delete localized name
    if (actor.localized_name) {
      await db.delete(TABLE_LOCALIZATIONS, actor.localized_name, tx);
    }
  });
}

// ============================================================================
// Read
// ============================================================================

export async function getAll(): Promise<Actor[]> {
  return db.select<Actor>(TABLE_ACTORS, query<Actor>().build());
}

export async function getById(id: number): Promise<Actor | null> {
  return db.selectById<Actor>(TABLE_ACTORS, id);
}

// ============================================================================
// Types
// ============================================================================

export interface CreateActorParams {
  /** Defaults to "New Actor" */
  name?: string;
  color?: string;
  grammatical_gender?: ActorGender;
  notes?: string | null;
}

export interface CreateActorResult {
  actor: Actor;
  localizedNameId: number;
}

// ============================================================================
// Create
// ============================================================================

/** Colors a new actor is given when none is chosen (one at random). */
export const NEW_ACTOR_COLORS = ['#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#d19a66', '#abb2bf'];

export async function create(params: CreateActorParams = {}): Promise<CreateActorResult> {
  const name = params.name ?? 'New Actor';
  let actor: Actor | undefined;
  let localization: Localization | undefined;

  checkActorGender(params.grammatical_gender);
  checkActorColor(params.color);
  const color = params.color ?? NEW_ACTOR_COLORS[Math.floor(Math.random() * NEW_ACTOR_COLORS.length)];

  await db.transaction(async (tx) => {
    // 1. Create localization for the actor's localized name
    localization = await db.insert<Localization>(
      TABLE_LOCALIZATIONS,
      {
        parent: null as any,
        name: null as any,
        is_system_created: true,
      },
      tx
    );

    // 2. Create the actor
    actor = await db.insert<Actor>(
      TABLE_ACTORS,
      {
        name,
        color,
        grammatical_gender: params.grammatical_gender ?? 'other',
        notes: params.notes ?? null,
        localized_name: localization.id,
        is_system_created: false,
      },
      tx
    );

    // 3. Point the localization's subject_actor back to the actor for gender resolution
    await db.updatePartial<Localization>(
      TABLE_LOCALIZATIONS,
      localization.id,
      { subject_actor: actor.id },
      tx
    );
  });

  if (!actor || !localization) throw new Error('Failed to create actor');

  let capturedActor: Actor = { ...actor };
  let capturedLocalization: Localization = { ...localization };

  registerUndoable(
    new Undoable(
      `Create actor "${name}"`,
      async () => {
        // Keep edits made since creation, so redo brings them back
        const currentActor = await db.selectById<Actor>(TABLE_ACTORS, capturedActor.id);
        const currentLocalization = await db.selectById<Localization>(TABLE_LOCALIZATIONS, capturedLocalization.id);
        if (currentActor) capturedActor = { ...currentActor };
        if (currentLocalization) capturedLocalization = { ...currentLocalization };
        await deleteInternal(capturedActor.id);
      },
      async () => {
        // The actor comes back in the same step, so its name keeps the actor as subject
        await bringUpToDate(TABLE_LOCALIZATIONS, [capturedLocalization], undefined, { actorIds: [capturedActor.id] });
        await db.transaction(async (tx) => {
          await db.insertWithId<Localization>(TABLE_LOCALIZATIONS, capturedLocalization, tx);
          await db.insertWithId<Actor>(TABLE_ACTORS, capturedActor, tx);
        });
      }
    )
  );

  return { actor, localizedNameId: localization.id };
}

// ============================================================================
// Update
// ============================================================================

export async function updateMany(oldActors: Actor[], newActors: Actor[]): Promise<Actor[]> {
  return updateRowsTracked<Actor>(TABLE_ACTORS, oldActors, newActors, oldActors.length > 1 ? 'Update actors' : 'Update actor');
}

export async function updateOne(oldActor: Actor, newActor: Actor): Promise<Actor> {
  const results = await updateMany([oldActor], [newActor]);
  return results[0];
}

// ============================================================================
// Delete
// ============================================================================

/** What deleting an actor changes: its nodes move to the default actor, and texts lose it as subject. */
export async function getRemovalImpact(actorId: number): Promise<{ nodes: number; localizationSubjects: number }> {
  return {
    nodes: await db.count<Node>(TABLE_NODES, query<Node>().where('actor').eq(actorId).build()),
    localizationSubjects: await db.count<Localization>(
      TABLE_LOCALIZATIONS,
      query<Localization>().where('subject_actor').eq(actorId).build()
    ),
  };
}

/** Delete an actor. Cannot be undone; see getRemovalImpact. */
export async function remove(actorId: number, options: Confirmed): Promise<void> {
  requireConfirmed(options, 'Deleting an actor');
  if (actorId === DB_DEFAULT_ACTOR_ID) {
    throw new Error('Cannot delete the default actor');
  }
  checkActorDeletable(await db.selectById<Actor>(TABLE_ACTORS, actorId), actorId);
  await deleteInternal(actorId);
  // Not undoable: reassigns potentially many nodes, user confirms via modal.
}
