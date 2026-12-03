(() => {
  function escapeFileName(name) {
    return name
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function escapePath(path) {
    return path
      .replace(/^\//, '')
      .split('/')
      .map((part) => encodeURIComponent(part))
      .join('/');
  }

  class PLFileUpload {
    // Not configurable at this point as this matches the request size limit enforced by the server (accounting for base64 overhead)
    maxFileSizeMB = 5;

    constructor(uuid, options) {
      this.uuid = uuid;
      this.files = [];
      this.audioPreviews = new Map();
      this.nextPreviewId = 0;
      this.audioPlayer = null;
      this.requiredFiles = options.requiredFiles || [];
      this.requiredFilesLowerCase = this.requiredFiles.map((f) => f.toLowerCase());
      this.requiredFilesRegex = options.requiredFilesRegex || [];
      // Initialized after files are downloaded
      this.requiredFilesUnmatchedRegex = this.requiredFilesRegex.slice();
      this.optionalFiles = options.optionalFiles || [];
      this.optionalFilesLowerCase = this.optionalFiles.map((f) => f.toLowerCase());
      this.optionalFilesRegex = options.optionalFilesRegex || [];

      // Checks whether a file name is acceptable
      // If yes, it returns the canonical name of the file, if not, it returns null
      // Note the priority order: first, fill required file names, then required patterns, then optional names, then optional patterns
      // We finish by checking if an existing file already matches the name.
      // This allows a file pattern already covered to be replaced with another file with the same name, presuming the file is acceptable if already submitted.
      this.findAcceptedFileName = (fileName) => {
        const fileNameLowerCase = fileName.toLowerCase();
        if (this.requiredFilesLowerCase.includes(fileNameLowerCase)) {
          return this.requiredFiles[this.requiredFilesLowerCase.indexOf(fileNameLowerCase)];
        }
        if (this.requiredFilesUnmatchedRegex.some((f) => new RegExp(f[0], 'i').test(fileName))) {
          return fileName;
        }
        if (this.optionalFilesLowerCase.includes(fileNameLowerCase)) {
          return this.optionalFiles[this.optionalFilesLowerCase.indexOf(fileNameLowerCase)];
        }
        if (this.optionalFilesRegex.some((f) => new RegExp(f[0], 'i').test(fileName))) {
          return fileName;
        }
        // Keep the uploaded casing; saveSubmittedFile replaces the existing file that differs only by case.
        if (this.files.some((f) => f.name.toLowerCase() === fileNameLowerCase)) return fileName;
        return null;
      };

      this.pendingFileDownloads = new Set();
      this.failedFileDownloads = new Set();

      const elementId = '#file-upload-' + uuid;
      this.element = $(elementId);
      if (!this.element) {
        throw new Error(`File upload element ${elementId} was not found!`);
      }

      if (options.submittedFileNames) {
        options.submittedFileNames.forEach((n) => {
          if (this.requiredFiles.includes(n)) return;
          const matchingRegex = this.requiredFilesUnmatchedRegex.findIndex((f) =>
            new RegExp(f[0], 'i').test(n),
          );
          if (matchingRegex !== -1) {
            this.requiredFilesUnmatchedRegex.splice(matchingRegex, 1);
          }
        });
        this.downloadExistingFiles(options.submittedFileNames).then(() => {
          this.syncFilesToHiddenInput();
        });
      }

      this.checkIconColor = options.checkIconColor;

      // We need to render after we start loading the existing files so that we
      // can pick up the right values from `pendingFileDownloads`.
      this.initializeTemplate();
      import('@prairielearn/audio-player').then(
        (module) => {
          this.audioPlayer = module;
          this.renderFileList();
        },
        (error) => {
          console.error(error);
          this.addWarningMessage(
            'Audio previews could not be loaded. Download audio files to open them.',
          );
        },
      );
    }

    async downloadExistingFiles(fileNames) {
      const submissionFilesUrl = this.element.data('submission-files-url');
      fileNames.forEach((file) => this.pendingFileDownloads.add(file));

      await Promise.all(
        fileNames.map(async (file) => {
          const escapedFileName = escapePath(file);
          const path = `${submissionFilesUrl}/${escapedFileName}`;
          try {
            const res = await fetch(path, { method: 'GET' });
            if (!res.ok) {
              throw new Error(`Failed to download file: ${res.status}`);
            }
            if (!res) {
              this.pendingFileDownloads.delete(file);
              this.failedFileDownloads.add(file);
              this.renderFileList();
              return;
            }

            // Avoid race condition with student initiated upload. If the student
            // added a file while this was loading, the file name would have been
            // removed from the list of pending downloads, so we can just ignore
            // the result.
            if (this.pendingFileDownloads.has(file)) {
              const blob = await res.blob();
              await this.addFileFromBlob(file, blob.size, blob, true);
            }
          } catch (e) {
            console.error(e);
          }
        }),
      );
    }

    /**
     * Initializes the file upload zone on the question.
     */
    initializeTemplate() {
      this.element.find('.upload-dropzone').each((_, /** @type {HTMLElement} */ dropzone) => {
        dropzone.addEventListener('click', () => {
          let input = this.element[0].querySelector('input[type="file"]');
          if (input == null) {
            input = document.createElement('input');
            input.type = 'file';
            input.multiple = true;
            input.classList.add('d-none');
            input.addEventListener('change', () => {
              this.addFiles(input.files); // no await
            });
            this.element[0].append(input);
          }
          input.value = null; // Clear the input so that the change event will fire even if the same file is selected
          input.click();
        });

        dropzone.addEventListener('dragenter', (event) => {
          if (event.dataTransfer?.types.includes('Files')) {
            event.preventDefault();
            dropzone.classList.add('dz-drag-hover');
          }
        });
        dropzone.addEventListener('dragleave', () => {
          dropzone.classList.remove('dz-drag-hover');
        });

        dropzone.addEventListener('dragover', (event) => {
          if (event.dataTransfer?.types.includes('Files')) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
            dropzone.classList.add('dz-drag-hover');
          }
        });

        dropzone.addEventListener('drop', (event) => {
          dropzone.classList.remove('dz-drag-hover');
          if (event.dataTransfer?.types.includes('Files')) {
            event.preventDefault();
            this.addFiles(event.dataTransfer.files); // no await
          }
        });
      });

      this.renderFileList();
    }

    async addFiles(/** @type {FileList} */ fileList) {
      for (const file of fileList) {
        const acceptedFileName = this.findAcceptedFileName(file.name);

        if (acceptedFileName === null) {
          // If the file matches a required regex, we show a different message, as the user may be attempting to replace an existing file with a different name.
          const regexMatch = this.requiredFilesRegex.find((f) =>
            new RegExp(f[0], 'i').test(file.name),
          );
          if (regexMatch) {
            this.addWarningMessage(
              `A file with pattern <strong>${escapeFileName(regexMatch[1])}</strong> is already provided. To replace it with <strong>${escapeFileName(file.name)}</strong>, delete the existing file first and then upload the new file.`,
            );
          } else {
            this.addWarningMessage(
              `<strong>${escapeFileName(file.name)}</strong> did not match any accepted file for this question.`,
            );
          }
          continue;
        }

        const existingFileSize = this.files
          // Don't count the size of the existing file with the same name, since
          // we're replacing it
          .filter((f) => f.name.toLowerCase() !== acceptedFileName.toLowerCase())
          .reduce((prev, next) => prev + next.size, 0);
        if (existingFileSize + file.size > this.maxFileSizeMB * 1024 * 1024) {
          this.addWarningMessage(
            `Combined file size of new file and existing files (<strong>${
              Math.round((existingFileSize + file.size) / 1024 / 10.24) / 100
            } MB</strong>) is greater than maximum file size of ${this.maxFileSizeMB} MB.`,
          );
          continue;
        }

        await this.addFileFromBlob(acceptedFileName, file.size, file, false);
      }
    }

    /**
     * Syncs the internal file array to the hidden input element
     * @type {[type]}
     */
    syncFilesToHiddenInput() {
      this.element.find('input[type="hidden"]').val(JSON.stringify(this.files));
    }

    addFileFromBlob(name, size, blob, isFromDownload) {
      this.pendingFileDownloads.delete(name);
      this.failedFileDownloads.delete(name);

      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = reject;
        reader.onabort = reject;
        reader.onload = (e) => {
          const dataUrl = e.target.result;

          // Extract base64 data from the data URL. The data URL format is
          // "data:<mime>;base64,<data>". For empty files, some browsers (e.g.
          // Chrome) return just "data:" with no comma, while others (e.g.
          // Firefox) return "data:...;base64," with an empty string after
          // the comma. We check for both cases.
          const commaSplitIdx = dataUrl.indexOf(',');
          const base64FileData = commaSplitIdx === -1 ? '' : dataUrl.slice(commaSplitIdx + 1);

          if (!base64FileData) {
            this.addWarningMessage(
              `<strong>${escapeFileName(name)}</strong> is empty, ignoring file.`,
            );
            this.renderFileList();
            resolve();
            return;
          }

          this.saveSubmittedFile(name, size, isFromDownload ? null : new Date(), base64FileData);
          this.refreshRequiredRegex();
          this.renderFileList();

          if (!isFromDownload) {
            // Ensure that students see a prompt if they try to navigate away
            // from the page without saving the form. This check is initially
            // disabled because we don't want students to see the prompt if they
            // haven't actually made any changes.
            this.element.find('input[type="hidden"]').removeAttr('data-skip-unload-check');
          }
          resolve();
        };

        reader.readAsDataURL(blob);
      });
    }

    /**
     * Saves or updates the given file.
     * @param {string} name Name of the file
     * @param {number} size Size of the file in bytes
     * @param {Date|null} date Date when the file was uploaded (null if file is downloaded)
     * @param {string} contents The file's base64-encoded contents
     */
    saveSubmittedFile(name, size, date, contents) {
      this.destroyAudioPreview(name);
      const idx = this.files.findIndex((file) => file.name.toLowerCase() === name.toLowerCase());
      if (idx === -1) {
        this.files.push({
          name,
          size,
          date,
          contents,
        });
      } else {
        this.files[idx].name = name;
        this.files[idx].contents = contents;
        this.files[idx].size = size;
        this.files[idx].date = date;
      }

      this.syncFilesToHiddenInput();
    }

    /**
     * Gets the base64-encoded contents of a file with the given name.
     * @param {string} name The desired file
     * @returns {string} The file's contents, or null if the file was not found
     */
    getSubmittedFileContents(name) {
      const file = this.files.find((file) => file.name === name);
      return file ? file.contents : null;
    }

    deleteUploadedFile(name) {
      this.destroyAudioPreview(name);
      this.pendingFileDownloads.delete(name);
      this.failedFileDownloads.delete(name);
      const idx = this.files.findIndex((file) => file.name === name);
      if (idx !== -1) {
        this.files.splice(idx, 1);
      }

      this.refreshRequiredRegex();
      this.syncFilesToHiddenInput();
      this.renderFileList();
    }

    destroyAudioPreview(name) {
      const key = name.toLowerCase();
      this.audioPreviews.get(key)?.player.destroy();
      this.audioPreviews.delete(key);
    }

    /**
     * Recomputes which required regex patterns are "filled" with uploaded files (and therefore no longer displayed)
     */
    refreshRequiredRegex() {
      this.requiredFilesUnmatchedRegex = this.requiredFilesRegex.slice();
      this.files.forEach((n) => {
        if (this.requiredFiles.includes(n.name)) return;
        const matchingRegex = this.requiredFilesUnmatchedRegex.findIndex((f) =>
          new RegExp(f[0], 'i').test(n.name),
        );
        if (matchingRegex !== -1) {
          this.requiredFilesUnmatchedRegex.splice(matchingRegex, 1);
        }
      });
    }

    /**
     * Generates markup to show the status of the uploaded files, including
     * previews of files as appropriate.
     */
    renderFileList() {
      // Existing-file downloads can finish after the question panel is replaced.
      if (!this.element[0].isConnected) return;

      const $fileList = this.element.find('.file-upload-status .card ul.list-group');

      // Save which cards are currently expanded
      const expandedFiles = [];
      $fileList.children().each(function () {
        const fileName = $(this).attr('data-file');
        if (fileName && $(this).find('.file-preview').hasClass('show')) {
          expandedFiles.push(fileName);
        }
      });

      const uuid = this.uuid;
      const rows = [];

      // This is called repeatedly with different parameters for required/optional/regex entries
      const renderFileListEntry = (fileName, isOptional = false, isWildcard = false) => {
        const existingAudio = this.audioPreviews.get(fileName.toLowerCase());
        if (existingAudio && !isWildcard) {
          rows.push(existingAudio.row);
          return;
        }
        const index = this.nextPreviewId++;
        const isExpanded = expandedFiles.includes(fileName);
        const fileData = this.getSubmittedFileContents(fileName);

        const $file = $(
          `<li class="list-group-item" data-file="${escapeFileName(fileName)}"></li>`,
        );
        const $fileStatusContainer = $('<div class="file-status-container d-flex flex-row"></div>');
        if (isExpanded) {
          $fileStatusContainer.removeClass('collapsed');
        }

        if (fileData) {
          $fileStatusContainer.addClass('has-preview');
        }
        $file.append($fileStatusContainer);
        const $fileStatusContainerLeft = $('<div class="flex-grow-1"></div>');
        $fileStatusContainer.append($fileStatusContainerLeft);
        if (this.pendingFileDownloads.has(fileName)) {
          $fileStatusContainerLeft.append(
            '<i class="file-status-icon fas fa-spinner fa-spin" aria-hidden="true"></i>',
          );
        } else if (this.failedFileDownloads.has(fileName)) {
          $fileStatusContainerLeft.append(
            '<i class="file-status-icon fas fa-circle-exclamation text-danger" aria-hidden="true"></i>',
          );
        } else if (fileData) {
          $fileStatusContainerLeft.append(
            `<i class="file-status-icon fas fa-check-circle" style="color: ${this.checkIconColor}" aria-hidden="true"></i>`,
          );
        } else {
          $fileStatusContainerLeft.append(
            '<i class="file-status-icon far fa-circle" aria-hidden="true"></i>',
          );
        }
        if (isOptional) {
          if (isWildcard) {
            $fileStatusContainerLeft.append(
              `Any files with pattern: <em>${escapeFileName(fileName)}</em> (optional)`,
            );
          } else {
            $fileStatusContainerLeft.append(`${escapeFileName(fileName)} (optional)`);
          }
        } else {
          if (isWildcard) {
            $fileStatusContainerLeft.append(
              `One file with pattern: <em>${escapeFileName(fileName)}</em>`,
            );
          } else {
            $fileStatusContainerLeft.append(escapeFileName(fileName));
          }
        }
        if (this.pendingFileDownloads.has(fileName)) {
          $fileStatusContainerLeft.append(
            '<p class="file-status">fetching previous submission...</p>',
          );
        } else if (this.failedFileDownloads.has(fileName)) {
          $fileStatusContainerLeft.append(
            '<p class="file-status">failed to fetch previous submission; upload this file again</p>',
          );
        } else if (!fileData) {
          $fileStatusContainerLeft.append('<p class="file-status">not uploaded</p>');
        } else {
          const uploadDate = this.files.find((file) => file.name === fileName).date;
          if (uploadDate !== null) {
            $fileStatusContainerLeft.append(
              `<p class="file-status">uploaded at ${uploadDate.toLocaleString()}</p>`,
            );
          } else {
            $fileStatusContainerLeft.append('<p class="file-status">uploaded and submitted</p>');
          }
        }
        if (fileData) {
          const $download = $(
            `<a download="${escapeFileName(fileName)}" class="btn btn-outline-secondary btn-sm me-1" href="data:application/octet-stream;base64,${fileData}">Download</a>`,
          );

          const $preview = $(
            `<div class="file-preview collapse" id="file-preview-${uuid}-${index}"></div>`,
          );

          const $deleteUpload = $(
            `<button type="button" class="btn btn-outline-secondary btn-sm me-1" id="file-delete-${uuid}-${index}">Delete</button>`,
          );

          const $imgPreview = $('<img class="mw-100 mt-2 d-none"/>');
          $preview.append($imgPreview);

          const $codePreview = $(
            '<pre class="bg-dark text-white rounded p-3 mt-2 mb-0 d-none"><code></code></pre>',
          );
          $preview.append($codePreview);

          if (isExpanded) {
            $preview.addClass('show');
          }

          const $fileButtons = $('<div class="align-self-center"></div>');
          $fileButtons.append($download);
          $deleteUpload.on('click', () => this.deleteUploadedFile(fileName));
          $fileButtons.append($deleteUpload);
          $fileButtons.append(
            `<button type="button" class="btn btn-outline-secondary btn-sm file-preview-button ${!isExpanded ? 'collapsed' : ''}" data-bs-toggle="collapse" data-bs-target="#file-preview-${uuid}-${index}" aria-expanded="${isExpanded ? 'true' : 'false'}" aria-controls="file-preview-${uuid}-${index}"><span class="file-preview-icon fas fa-angle-down"></span></button>`,
          );
          $fileStatusContainer.append($fileButtons);

          try {
            // We don't use Uint8Array.fromBase64 because it is not supported in
            // all browsers (e.g. Safari). atob returns a string where every
            // char code represents a byte, so we need to convert it to a
            // Uint8Array to properly interpret it. We only convert it to
            // unicode text if needed.
            const binaryData = Uint8Array.from(atob(fileData), (c) => c.charCodeAt(0));
            const isPdf = this.isPdf(binaryData);
            const audioType = !isPdf && this.audioPlayer?.getAudioMimeType(fileName);

            if (audioType) {
              const root = document.createElement('div');
              root.className = 'mt-2';
              $preview.append(root);
              const player = this.audioPlayer.mountAudioPlayer(root, {
                source: new Blob([binaryData], { type: audioType }),
                label: fileName,
              });
              this.audioPreviews.set(fileName.toLowerCase(), { row: $file[0], player });
              $preview.on('hide.bs.collapse', () => player.pause());
              this.expandPreviewForFile($file, $preview);
            } else {
              const url = URL.createObjectURL(
                new Blob([binaryData], isPdf ? { type: 'application/pdf' } : undefined),
              );
              if (isPdf) {
                const $objectPreview = $(
                  `<div class="mt-2 ratio ratio-4x3">
                   <object class="js-file-preview-pdf" type="application/pdf" data="${url}" aria-label="PDF file preview">
                     This PDF cannot be displayed. Use the Download button to open it.
                   </object>
                 </div>`,
                );
                $preview.append($objectPreview);
                this.expandPreviewForFile($file, $preview);
              } else {
                // First try to display the file as an image. If that fails,
                // try to display it as text.
                $imgPreview
                  .on('load', () => {
                    $imgPreview.removeClass('d-none');
                    this.expandPreviewForFile($file, $preview);
                    URL.revokeObjectURL(url);
                  })
                  .on('error', () => {
                    URL.revokeObjectURL(url);
                    if (!this.isBinary(binaryData)) {
                      // To support unicode strings, we use a TextDecoder.
                      $codePreview.find('code').text(new TextDecoder().decode(binaryData));
                    } else {
                      $codePreview.find('code').text('Binary file not previewed.');
                    }
                    $codePreview.removeClass('d-none');
                    this.expandPreviewForFile($file, $preview);
                  })
                  .attr('src', url);
              }
            }
          } catch (err) {
            // This is a defensive catch in case the file is not a valid base64
            // string. This should never happen, but if it does, we don't want
            // to break the entire file upload element.
            console.error(err);
            $preview.append(
              $(
                '<div class="alert alert-info mt-2" role="alert">Content preview is not available for this type of file.</div>',
              ),
            );
          }
          $file.append($preview);
        }

        rows.push($file[0]);
      };

      // First list required files...
      this.requiredFiles.forEach((n) => renderFileListEntry(n));
      // ... then uploaded files matching a required regex (in 1:1 mapping) ...
      const matchedRegex = [];
      const matchedRegexFiles = [];
      this.files
        .map((f) => f.name)
        .filter((n) => {
          if (this.requiredFiles.includes(n)) return false;
          const matchingRegex = this.requiredFilesRegex.findIndex(
            (f) => new RegExp(f[0], 'i').test(n) && !matchedRegex.includes(f),
          );
          if (matchingRegex !== -1) {
            matchedRegex.push(this.requiredFilesRegex[matchingRegex]);
            matchedRegexFiles.push(n);
            return true;
          } else {
            return false;
          }
        })
        .forEach((n) => renderFileListEntry(n));
      // ...then unmatched required regexes ...
      this.requiredFilesUnmatchedRegex.forEach((n) => renderFileListEntry(n[1], false, true));
      // ...then optional file names...
      this.optionalFiles.forEach((n) => renderFileListEntry(n, true));
      // ...then all remaining uploaded files (matching a wildcard regex)...
      this.files
        .map((f) => f.name)
        .filter(
          (n) =>
            !this.requiredFiles.includes(n) &&
            !this.optionalFiles.includes(n) &&
            !matchedRegexFiles.includes(n),
        )
        .forEach((n) => renderFileListEntry(n, true));
      // ...and finally all wildcard patterns (which might accept an arbitrary number of uploads)
      this.optionalFilesRegex.map((n) => n[1]).forEach((n) => renderFileListEntry(n, true, true));

      // Remove obsolete rows first so inserting their replacements does not move
      // an unchanged audio element and interrupt its playback.
      const retained = new Set(rows);
      $fileList.children().each((_, row) => {
        if (!retained.has(row)) $(row).remove();
      });
      let next = $fileList[0].firstChild;
      for (const row of rows) {
        if (row !== next) $fileList[0].insertBefore(row, next);
        next = row.nextSibling;
      }
    }

    addWarningMessage(message) {
      const $alert = $(
        '<div class="alert alert-warning alert-dismissible" role="alert"><button type="button" class="btn-close" data-bs-dismiss="alert" aria-label="Close"></button></div>',
      );
      $alert.append(message);
      this.element.find('.messages').find('.alert').remove();
      this.element.find('.messages').append($alert);
    }

    expandPreviewForFile(container, preview) {
      preview.addClass('show');
      container.find('.file-preview-button').removeClass('collapsed').attr('aria-expanded', 'true');
    }

    /**
     * Checks if the given file contents should be treated as binary or
     * text. Uses the same method as git: if the first 8000 bytes contain a
     * NUL character ('\0'), we consider the file to be binary.
     * http://stackoverflow.com/questions/6119956/how-to-determine-if-git-handles-a-file-as-binary-or-as-text
     * @param {Uint8Array} binaryData The binary data to check
     * @returns {boolean} If the file is recognized as binary
     */
    isBinary(binaryData) {
      return binaryData.subarray(0, 8000).includes(0);
    }

    /**
     * Checks if the given file contents should be interpreted as a PDF file.
     * Using the magic numbers from the `file` utility command:
     * https://github.com/file/file/blob/master/magic/Magdir/pdf
     *
     * @param {Uint8Array} binaryData The binary data to check
     * @returns {boolean} If the file is recognized as a PDF
     */
    isPdf(binaryData) {
      // Consider the first 8 bytes, to contain both the prefix and a potential BOM.
      return new TextDecoder().decode(binaryData.subarray(0, 8)).match(/^\n?%PDF/);
    }
  }

  window.PLFileUpload = PLFileUpload;
})();
