# `pl-template` element

Displays boilerplate HTML from mustache templates in a reusable way.

## Sample element

```html title="question.html"
<pl-template file-name="templates/card.mustache">
  <pl-variable name="header">This is the card header.</pl-variable>
  <pl-variable name="body">This is the card body.</pl-variable>
  <pl-variable name="footer">This is the card footer.</pl-variable>
</pl-template>
```

Along with the sample usage of the element, we include a sample template file. This is the file
`templates/card.mustache`, stored in the course's `serverFilesCourse` directory:

```html title="templates/card.mustache"
<section class="card my-2" {{#header}}aria-labelledby="card-header-{{uuid}}"{{/header}}>
  {{#header}}
    <div class="card-header" id="card-header-{{uuid}}">{{header}}</div>
  {{/header}}
  <div class="card-body">
    <div class="card-text">{{{body}}}</div>
  </div>
  {{#footer}}
    <div class="card-footer">{{footer}}</div>
  {{/footer}}
</section>
```

!!! note

    The sample element did not define the `uuid` variable, as each `pl-template` element
    has a unique one defined internally.

## Customizations

| Attribute               | Type                                                                                                      | Default               | Description                                                                                                  |
| ----------------------- | --------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------ |
| `directory`             | `"question"`, `"clientFilesQuestion"`, `"clientFilesCourse"`, `"serverFilesCourse"`, `"courseExtensions"` | `"serverFilesCourse"` | Parent directory to locate `file-name`.                                                                      |
| `file-name`             | string                                                                                                    | —                     | File name of the outer template to use.                                                                      |
| `log-tag-warnings`      | boolean                                                                                                   | true                  | Whether to log warnings if a rendered template contains elements which are not guaranteed to work correctly. |
| `log-variable-warnings` | boolean                                                                                                   | false                 | Whether to log warnings when rendering templates with undefined variables. Useful for debugging.             |

Inside the `pl-template` element, variables for use in rendering the template may be specified with a `pl-variable` tag. Each `pl-variable` tag can be used to define a variable with data from a file or with the contents of the tag (but not both). Note that substitution is **not** applied to external files used in `pl-variable` (files are used as-is). The `pl-variable` tag supports the following attributes:

| Attribute         | Type                                                                                                      | Default               | Description                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------- |
| `directory`       | `"question"`, `"clientFilesQuestion"`, `"clientFilesCourse"`, `"serverFilesCourse"`, `"courseExtensions"` | `"serverFilesCourse"` | Parent directory to locate `file-name`.                       |
| `file-name`       | string                                                                                                    | —                     | File name to use if variable data is being taken from a file. |
| `name`            | string                                                                                                    | —                     | Variable name to assign the data defined by this tag.         |
| `trim-whitespace` | boolean                                                                                                   | true                  | Whether to trim whitespace of data specified by this tag.     |

## Details

Because of the way that elements are rendered in PrairieLearn, templates should only contain other decorative elements. In particular, **elements that accept and/or grade student input used within this element will not work correctly.** When rendering a template, all entries from `data["params"]` and `data["preferences"]` are included as available variables and may be used when the template is rendered, using the `{{params.variable_name}}` or `{{preferences.variable_name}}` syntax. Each instance of the `pl-template` element also has a unique `uuid` variable available for rendering. Templates may also be used within other templates.

!!! note

    The id `#` CSS selector does _not_ work for ids that start with a number, so uuids should be prefixed (as these may start with a number).

## Example implementations

- [element/template]

---

[element/template]: https://github.com/PrairieLearn/PrairieLearn/tree/master/exampleCourse/questions/element/template
