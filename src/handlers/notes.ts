import { randomUUID } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export interface Note {
  userId: string;
  noteId: string;
  title: string;
  content: string;
  createdAt: string;
}

const json = (statusCode: number, body: unknown): APIGatewayProxyResult => ({
  statusCode,
  headers: {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  },
  body: JSON.stringify(body),
});

/** The user id always comes from the verified Cognito token, never from the request. */
const userIdOf = (event: APIGatewayProxyEvent): string | undefined =>
  event.requestContext.authorizer?.claims?.sub;

const tableName = (): string => {
  const name = process.env.TABLE_NAME;
  if (!name) throw new Error('TABLE_NAME is not set');
  return name;
};

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const userId = userIdOf(event);
  if (!userId) return json(401, { message: 'Unauthorized' });

  const noteId = event.pathParameters?.noteId;

  try {
    switch (`${event.httpMethod} ${noteId ? 'item' : 'collection'}`) {
      case 'GET collection': {
        const res = await ddb.send(
          new QueryCommand({
            TableName: tableName(),
            KeyConditionExpression: 'userId = :u',
            ExpressionAttributeValues: { ':u': userId },
          }),
        );
        return json(200, { items: res.Items ?? [] });
      }

      case 'POST collection': {
        let input: { title?: unknown; content?: unknown };
        try {
          input = JSON.parse(event.body ?? '{}');
        } catch {
          return json(400, { message: 'Body must be valid JSON' });
        }
        // API Gateway already validates the body; this check protects the function on its own.
        if (typeof input.title !== 'string' || input.title.trim() === '' || input.title.length > 200) {
          return json(400, { message: 'title is required (1 to 200 characters)' });
        }
        if (input.content !== undefined && (typeof input.content !== 'string' || input.content.length > 10000)) {
          return json(400, { message: 'content must be a string of at most 10,000 characters' });
        }
        const note: Note = {
          userId,
          noteId: randomUUID(),
          title: input.title.trim(),
          content: (input.content as string | undefined) ?? '',
          createdAt: new Date().toISOString(),
        };
        await ddb.send(
          new PutCommand({
            TableName: tableName(),
            Item: note,
            ConditionExpression: 'attribute_not_exists(noteId)',
          }),
        );
        return json(201, note);
      }

      case 'GET item': {
        const res = await ddb.send(new GetCommand({ TableName: tableName(), Key: { userId, noteId } }));
        return res.Item ? json(200, res.Item) : json(404, { message: 'Note not found' });
      }

      case 'DELETE item': {
        const res = await ddb.send(
          new DeleteCommand({
            TableName: tableName(),
            Key: { userId, noteId },
            ReturnValues: 'ALL_OLD',
          }),
        );
        return res.Attributes ? json(204, {}) : json(404, { message: 'Note not found' });
      }

      default:
        return json(405, { message: 'Method not allowed' });
    }
  } catch (err) {
    // Log the details for operators, return nothing internal to the caller.
    console.error(JSON.stringify({ level: 'error', message: (err as Error).message, method: event.httpMethod }));
    return json(500, { message: 'Internal server error' });
  }
};
