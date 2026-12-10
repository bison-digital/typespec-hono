import "@typespec/http";

using Http;

/**
 * Three values whose published schema changed in `@typespec/openapi3` 1.18, sent in a request body
 * and served in a response, so the suite grades what a caller of the generated server gets.
 *
 * - `size` is a tuple: `minItems: 2` and `maxItems: 2`, beside `prefixItems` at 3.1 and beside
 *   `items: {}` at 3.0.
 * - `status` is an enum whose member `legacy` is published as its `application/json` encoded name,
 *   `"shelved"`, rather than its value `2`.
 * - `tags` is a named list of a model the create does not reshape. `isbn` is sent and never served,
 *   so the create body is `BookCreate`, and it holds the canonical `Tags` rather than a `TagsCreate`
 *   of its own.
 */
@service(#{ title: "Bookshop" })
namespace Bookshop;

enum BookStatus {
  active: 1,
  @encodedName("application/json", "shelved")
  legacy: 2,
}

model Tag {
  label: string;
}

model Tags is Tag[];

model Book {
  @visibility(Lifecycle.Read) id: string;
  @visibility(Lifecycle.Create) isbn: string;
  title: string;
  status: BookStatus;
  size: [int32, int32];
  tags: Tags;
}

@route("/books") @post op createBook(@body book: Book): Book;
