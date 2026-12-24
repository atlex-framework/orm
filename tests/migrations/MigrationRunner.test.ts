import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Knex } from 'knex'

import type { DatabaseConfig } from '../../src/Connection.js'
import { ConnectionRegistry } from '../../src/ConnectionRegistry.js'
import { MigrationRunner } from '../../src/migrations/MigrationRunner.js'

/** Migration files import the ORM from source so they share this test's ConnectionRegistry. */
const ORM_ENTRY = new URL('../../src/index.ts', import.meta.url).href
const PG_PORT = process.env.ATLEX_TEST_PG_PORT

/** One pooled connection: any query that escapes the migration's transaction times out. */
const POOL = { min: 1, max: 1, acquireTimeoutMillis: 1000 }

const DOWN = `export async function down() { await Schema.dropIfExists('widgets') }`
const CREATE_WIDGETS = `await Schema.create('widgets', (t) => { t.increments('id'); t.string('name').nullable() })`

let dir: string

function knex(): Knex {
  return ConnectionRegistry.instance().default()._knex()
}

function runner(): MigrationRunner {
  return new MigrationRunner({ migrationsPath: dir })
}

async function writeMigration(name: string, body: string): Promise<void> {
  const header = `import { ConnectionRegistry, Schema, db } from ${JSON.stringify(ORM_ENTRY)}\n`
  await fs.writeFile(path.join(dir, `${name}.ts`), header + body)
}

async function setUp(config: DatabaseConfig): Promise<void> {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atlex-migrations-'))
  ConnectionRegistry.resetForTests()
  ConnectionRegistry.instance().register('default', config)
}

async function tearDown(): Promise<void> {
  await ConnectionRegistry.instance().default().close()
  ConnectionRegistry.resetForTests()
  await fs.rm(dir, { recursive: true, force: true })
}

function defineSharedTests(): void {
  const accessPaths: Record<string, string> = {
    'Schema only': '',
    'ctx.connection._knex()': `await ctx.connection._knex().raw('create table gadgets (id int)')`,
    'ctx.connection.getKnex()': `await ctx.connection.getKnex().raw('create table gadgets (id int)')`,
    'ConnectionRegistry default()._knex()': `await ConnectionRegistry.instance().default()._knex().raw('create table gadgets (id int)')`,
    'db() query builder': `await db('widgets').insert({ name: 'x' })`,
    'nested knex.transaction()': `await ctx.connection._knex().transaction(async (t) => { await t('widgets').insert({ name: 'x' }) })`,
    'nested db().transaction()': `await db('widgets').transaction(async (q) => { await q.insert({ name: 'x' }) })`,
  }

  it.each(Object.entries(accessPaths))(
    'a failing up() leaves no schema change and no record (%s)',
    async (_label, statement) => {
      await writeMigration(
        '001_fails',
        `export async function up(ctx) { ${CREATE_WIDGETS}; ${statement}; throw new Error('boom') }\n${DOWN}`,
      )

      await expect(runner().migrate()).rejects.toThrow('Migration failed in [001_fails]: boom')

      expect(await knex().schema.hasTable('widgets')).toBe(false)
      expect(await knex().schema.hasTable('gadgets')).toBe(false)
      expect(await knex()('migrations')).toHaveLength(0)
    },
  )

  it('keeps earlier migrations of the batch and can be re-run after a fix', async () => {
    await writeMigration('001_ok', `export async function up() { ${CREATE_WIDGETS} }\n${DOWN}`)
    await writeMigration(
      '002_fails',
      `export async function up() { await Schema.create('gadgets', (t) => { t.increments('id') }); if (!globalThis.__atlexFixed) throw new Error('boom') }\nexport async function down() { await Schema.dropIfExists('gadgets') }`,
    )
    await expect(runner().migrate()).rejects.toThrow('Migration failed in [002_fails]: boom')
    expect(await knex()('migrations').pluck('migration')).toEqual(['001_ok'])
    expect(await knex().schema.hasTable('widgets')).toBe(true)

    const flags = globalThis as { __atlexFixed?: boolean }
    flags.__atlexFixed = true
    try {
      expect((await runner().migrate()).ran).toEqual(['002_fails'])
    } finally {
      delete flags.__atlexFixed
    }
    expect(await knex().schema.hasTable('gadgets')).toBe(true)
  })

  it('a failing down() keeps the schema and the record', async () => {
    await writeMigration(
      '001_down_fails',
      `export async function up() { ${CREATE_WIDGETS} }\nexport async function down() { await Schema.drop('widgets'); throw new Error('boom') }`,
    )
    await runner().migrate()

    await expect(runner().rollback()).rejects.toThrow('Migration failed in [001_down_fails]: boom')

    expect(await knex().schema.hasTable('widgets')).toBe(true)
    expect(await knex()('migrations')).toHaveLength(1)
  })

  it('migrates and rolls back successfully', async () => {
    await writeMigration('001_ok', `export async function up() { ${CREATE_WIDGETS} }\n${DOWN}`)

    expect(await runner().migrate()).toEqual({
      ran: ['001_ok'],
      batch: 1,
      migrationTableCreated: true,
    })
    expect(await runner().rollback()).toEqual({ rolledBack: ['001_ok'], batch: 1 })

    expect(await knex().schema.hasTable('widgets')).toBe(false)
    expect(await knex()('migrations')).toHaveLength(0)
  })

  it('ping() inside up() uses the migration transaction', async () => {
    await writeMigration(
      '001_ping',
      `export async function up(ctx) { if (!(await ctx.connection.ping())) throw new Error('ping failed') }\n${DOWN}`,
    )
    expect((await runner().migrate()).ran).toEqual(['001_ping'])
  })

  it('an error caught around a nested transaction does not abort the migration', async () => {
    await writeMigration(
      '001_savepoint',
      `export async function up(ctx) { ${CREATE_WIDGETS}; try { await ctx.connection._knex().transaction((t) => t.raw('select * from missing_table')) } catch {} await db('widgets').insert({ name: 'x' }) }\n${DOWN}`,
    )
    await runner().migrate()
    expect(await knex()('widgets')).toHaveLength(1)
  })

  it('withinTransaction = false runs outside a transaction', async () => {
    await writeMigration(
      '001_opt_out',
      `export const withinTransaction = false\nexport async function up() { ${CREATE_WIDGETS}; throw new Error('boom') }\n${DOWN}`,
    )

    await expect(runner().migrate()).rejects.toThrow('Migration failed in [001_opt_out]: boom')

    expect(await knex().schema.hasTable('widgets')).toBe(true)
    expect(await knex()('migrations')).toHaveLength(0)
  })

  it('rejects a non-boolean withinTransaction export', async () => {
    await writeMigration(
      '001_invalid',
      `export const withinTransaction = 'no'\nexport async function up() {}\n${DOWN}`,
    )
    await expect(runner().migrate()).rejects.toThrow('Invalid migration module "001_invalid"')
  })
}

describe('MigrationRunner (sqlite)', () => {
  beforeEach(async () => {
    await setUp({ driver: 'better-sqlite3', database: ':memory:', pool: POOL })
  })
  afterEach(tearDown)

  defineSharedTests()

  it('altering a parent table keeps its ON DELETE CASCADE children', async () => {
    await writeMigration(
      '001_tables',
      `export async function up(ctx) {
        const k = ctx.connection._knex()
        await k.schema.createTable('parents', (t) => { t.integer('id').primary(); t.string('old').nullable() })
        await k.schema.createTable('children', (t) => { t.integer('parent_id').references('id').inTable('parents').onDelete('CASCADE') })
        await k('parents').insert({ id: 1 })
        await k('children').insert({ parent_id: 1 })
      }\n${DOWN}`,
    )
    await writeMigration(
      '002_alter',
      `export async function up(ctx) { await ctx.connection._knex().schema.alterTable('parents', (t) => { t.dropColumn('old') }) }\n${DOWN}`,
    )

    await runner().migrate()

    expect(await knex()('children')).toHaveLength(1)
    expect(await knex().raw('PRAGMA foreign_keys')).toEqual([{ foreign_keys: 1 }])
  })
})

describe.skipIf(PG_PORT === undefined)('MigrationRunner (postgres)', () => {
  beforeEach(async () => {
    await setUp({
      driver: 'pg',
      host: '127.0.0.1',
      port: Number(PG_PORT),
      username: 'postgres',
      password: 'atlex',
      database: 'postgres',
      schema: `atlex_${Date.now()}`,
      pool: POOL,
    })
  })
  afterEach(tearDown)

  defineSharedTests()

  const CONCURRENTLY = `await ConnectionRegistry.instance().default()._knex().raw('create index concurrently widgets_name_idx on widgets (name)')`

  it('CREATE INDEX CONCURRENTLY works with withinTransaction = false', async () => {
    await writeMigration('001_table', `export async function up() { ${CREATE_WIDGETS} }\n${DOWN}`)
    await writeMigration(
      '002_index',
      `export const withinTransaction = false\nexport async function up() { ${CONCURRENTLY} }\n${DOWN}`,
    )
    expect((await runner().migrate()).ran).toEqual(['001_table', '002_index'])
  })

  it('CREATE INDEX CONCURRENTLY fails without the opt-out', async () => {
    await writeMigration(
      '001_index',
      `export async function up() { ${CREATE_WIDGETS}; ${CONCURRENTLY} }\n${DOWN}`,
    )
    await expect(runner().migrate()).rejects.toThrow('cannot run inside a transaction block')
    expect(await knex().schema.hasTable('widgets')).toBe(false)
  })
})
