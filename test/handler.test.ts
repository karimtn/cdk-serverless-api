import { DeleteCommand, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { ddb, handler } from '../src/handlers/notes';

const ddbMock = mockClient(ddb);

const event = (over: Partial<APIGatewayProxyEvent> & { sub?: string | null } = {}): APIGatewayProxyEvent => {
  const { sub = 'user-123', ...rest } = over;
  return {
    httpMethod: 'GET',
    path: '/notes',
    body: null,
    pathParameters: null,
    headers: {},
    requestContext: { authorizer: sub ? { claims: { sub } } : undefined },
    ...rest,
  } as unknown as APIGatewayProxyEvent;
};

beforeEach(() => {
  ddbMock.reset();
  process.env.TABLE_NAME = 'notes-test';
});

describe('notes handler', () => {
  test('rejects a request without a verified user', async () => {
    const res = await handler(event({ sub: null }));
    expect(res.statusCode).toBe(401);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  test('lists only the caller’s notes', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [{ noteId: 'n1', title: 'Hello' }] });
    const res = await handler(event());
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).items).toHaveLength(1);
    const input = ddbMock.commandCalls(QueryCommand)[0].args[0].input;
    expect(input.ExpressionAttributeValues).toEqual({ ':u': 'user-123' });
  });

  test('creates a note owned by the caller, whatever the body says', async () => {
    ddbMock.on(PutCommand).resolves({});
    const res = await handler(
      event({ httpMethod: 'POST', body: JSON.stringify({ title: ' My note ', content: 'Text', userId: 'someone-else' }) }),
    );
    expect(res.statusCode).toBe(201);
    const item = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item!;
    expect(item.userId).toBe('user-123');
    expect(item.title).toBe('My note');
    expect(item).not.toHaveProperty('someone-else');
  });

  test.each([
    ['missing title', JSON.stringify({ content: 'x' })],
    ['empty title', JSON.stringify({ title: '   ' })],
    ['title too long', JSON.stringify({ title: 'a'.repeat(201) })],
    ['invalid JSON', '{not json'],
  ])('returns 400 for %s', async (_case, body) => {
    const res = await handler(event({ httpMethod: 'POST', body }));
    expect(res.statusCode).toBe(400);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  test('reads a note with the caller’s id in the key', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { noteId: 'n1' } });
    const res = await handler(event({ pathParameters: { noteId: 'n1' } }));
    expect(res.statusCode).toBe(200);
    expect(ddbMock.commandCalls(GetCommand)[0].args[0].input.Key).toEqual({ userId: 'user-123', noteId: 'n1' });
  });

  test('returns 404 for a note that does not exist (or belongs to someone else)', async () => {
    ddbMock.on(GetCommand).resolves({});
    const res = await handler(event({ pathParameters: { noteId: 'other' } }));
    expect(res.statusCode).toBe(404);
  });

  test('deletes a note', async () => {
    ddbMock.on(DeleteCommand).resolves({ Attributes: { noteId: 'n1' } });
    const res = await handler(event({ httpMethod: 'DELETE', pathParameters: { noteId: 'n1' } }));
    expect(res.statusCode).toBe(204);
  });

  test('hides internal errors from the caller', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    ddbMock.on(QueryCommand).rejects(new Error('AccessDenied: arn:aws:dynamodb:secret'));
    const res = await handler(event());
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('arn:aws');
    spy.mockRestore();
  });
});
