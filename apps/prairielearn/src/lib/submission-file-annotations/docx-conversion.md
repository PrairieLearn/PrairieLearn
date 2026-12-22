# Word submission previews

PrairieLearn sends a DOCX to a private [Gotenberg LibreOffice conversion service](https://gotenberg.dev/docs/libreoffice/convert) when an instructor first opens the file for annotation. It keeps the uploaded Word file and uses the generated PDF for both grading and student feedback. Downloading the Word file works even when conversion is disabled or fails.

## Run the local service

With Docker running, start the converter from the repository root.

```sh
docker compose -p pl-annotation-preview -f docker-compose-docx.yml up -d
curl --fail http://127.0.0.1:3047/health
```

Set `"docxConversionUrl": "http://127.0.0.1:3047"` in your local PrairieLearn config and restart the app. This address assumes the PrairieLearn process runs on the host. A PrairieLearn container needs a private route to the conversion service inside its own deployment. The default setting is `null`, which disables new conversions.

To try it, sync the test course, open the **Annotated answers** homework in **Sp15**, and upload the repository’s sample file, `apps/prairielearn/src/tests/testSubmissionFiles/worksheet.docx`, to **Word worksheet**. Open that submission on the instructor manual grading page. The fixture contains ordinary text, a recurrence, and a table.

The following command stops the converter and leaves PrairieLearn and its database running.

```sh
docker compose -p pl-annotation-preview -f docker-compose-docx.yml down
```

## Deployment considerations

- The service receives complete student submissions. Run it inside your own infrastructure. Restrict inbound access to PrairieLearn, protect traffic in transit between hosts, and deny the conversion worker outbound access. Do not send student work to a public conversion endpoint.
- The local Compose configuration uses an isolated Docker network and a loopback-only proxy. Its worker runs as an unprivileged user with a read-only filesystem and bounded temporary storage. It has no host mounts, course files, cloud credentials, or database access. Only the conversion and health routes are exposed.
- Keep macros, downloads, webhooks, and external LibreOffice requests disabled. The example sets a four-request queue and a 45-second request timeout, along with process, CPU, and memory limits. Keep these protections when deploying the [service](https://gotenberg.dev/docs/configuration).
- PrairieLearn accepts recognizable, unencrypted DOCX files up to 20 MiB and caps converted previews at 32 MiB. The normal submission upload limit still applies. Legacy Word files and macro-enabled formats are unsupported. Documents that depend on external resources or unavailable fonts can look different from Word. The original download remains available for comparison.
- The container images are pinned by digest. Update them regularly and try representative submissions when upgrading LibreOffice or adding fonts. Verify that existing feedback still uses the exact PDF saved with the grade.
