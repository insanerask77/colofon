## MODIFIED Requirements

### Requirement: Sending and the response

The request SHALL be sent, and its response returned and masked, exactly as `request` does (`secret-requests`, "Sending the request" and "Masked response"): no cookie or credential of the platform's, no redirects followed, a 30-second budget, a tool error for a failure to connect, a timeout or a TLS error, an error status returned as a result and not a tool error, text bodies cut at 1 MB. A binary body of an `api_call` SHALL be stored for download, as `Downloading a response` says, and described by its type and size; one that can't be stored, and a binary body of an upload, SHALL be described by its type and size only. Every secret part of the API's credential (every part's value for `custom`), the `basic` user and the `basic` header's Base64 SHALL be masked as `[credential:<api>]`, `<api>` being the API's name, in the headers, the body and any error text, also in their Base64, Base64url and percent-encoded forms, values shorter than 4 characters excepted. A stored binary body SHALL NOT be masked. A call SHALL record the API's last use.

#### Scenario: Echoed token

- **WHEN** the service answers with a body holding the `bearer` token of the API `grafana`
- **THEN** the returned body SHALL hold `[credential:grafana]` where the token was

#### Scenario: Echoed secret part

- **WHEN** the service answers with a body holding the `X-Api-Secret` value of the API `komodo`
- **THEN** the returned body SHALL hold `[credential:komodo]` where the value was

#### Scenario: Error status

- **WHEN** the service answers `404` with a JSON error
- **THEN** the result SHALL NOT be a tool error, and SHALL show status 404 and the masked body

#### Scenario: Redirect not followed

- **WHEN** the service answers `302` with a `location` on another host
- **THEN** the result SHALL show status 302 and that `location`, and no request SHALL be sent to the other host

### Requirement: Upload tickets

A ticket SHALL be unguessable, last 5 minutes, work once, and be bound to its user and to what it was asked for: a call (API, operation and parameters), a document to save (the `api_save` fields), a document to download (the API) or a stored response to download (that response). A ticket SHALL NOT serve any other of those. A user SHALL hold at most 20 pending tickets, those of stored responses included; asking for another SHALL drop the oldest. The ticket SHALL travel in the `x-upload-ticket` header and SHALL NOT be logged.

#### Scenario: Used twice

- **WHEN** a ticket is sent a second time, whatever happened the first
- **THEN** the answer SHALL be `401` and nothing SHALL be sent to the API

## ADDED Requirements

### Requirement: Downloading a response

When the response to an `api_call` has a binary body (a `content-type` that isn't text) of at most 100 MB, the platform SHALL keep its bytes and `api_call` SHALL add to its result a ticket and a `curl` command that saves them to a file. The result SHALL still hold the status and the headers, and describe the body by its type and size. The command SHALL name no path of the platform's and SHALL be a single-use `GET` on `<origin>/mcp/upload` carrying the ticket in `x-upload-ticket`. Nothing SHALL be sent to the API again.

`GET` on `/mcp/upload` with that ticket SHALL answer `200` with the stored bytes and their `content-type`, as a download that is not cached and that the browser or a client SHALL NOT interpret (`content-disposition: attachment` and `x-content-type-options: nosniff`), and the platform SHALL discard them. It SHALL check again that the ticket's user still has the API, and answer `403` if not. A ticket past its time, spent, or whose bytes were dropped SHALL answer `401`. A method other than `GET` SHALL answer `405`.

A user SHALL hold at most 5 stored responses (a new one drops the oldest) and the platform at most 1 GB of them. A body over 100 MB, one that didn't arrive whole within the call's budget, or one that doesn't fit these limits, SHALL be described by its type and size as before, with the reason, and no ticket SHALL be issued. Stored bytes SHALL be discarded when downloaded, when their ticket expires, when they are dropped, and when the backend starts.

#### Scenario: Getting an image

- **WHEN** an agent calls `api_call` on an operation that answers `image/png` of 200 KB, and runs the returned command with `-o chart.png`
- **THEN** `chart.png` SHALL hold the API's bytes unchanged, and the call SHALL have reached the API once

#### Scenario: Used twice

- **WHEN** the command is run a second time
- **THEN** the answer SHALL be `401` and no bytes SHALL be returned

#### Scenario: Too large

- **WHEN** the API answers a 300 MB `application/zip`
- **THEN** the result SHALL describe it as `application/zip` of more than 100 MB, say it isn't downloadable, and hold no ticket

#### Scenario: Cut by the time budget

- **WHEN** the API's 80 MB `application/zip` is still arriving when the call's budget runs out
- **THEN** the result SHALL say the body is incomplete and hold no ticket, and nothing SHALL be stored

#### Scenario: The share is gone

- **WHEN** the owner stops sharing the API after the call and before the download
- **THEN** the download SHALL answer `403` and return no bytes

#### Scenario: Another ticket

- **WHEN** a ticket from `api_upload` or `api_document` is used where a response is expected, or a response ticket where they are
- **THEN** it SHALL NOT serve it and no bytes SHALL be returned or sent
