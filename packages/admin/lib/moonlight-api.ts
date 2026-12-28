export class RequestError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code?: string,
		readonly requestId?: string
	) {
		super(message);
	}
	confirmedRejection(requestId: string) {
		if (this.requestId !== requestId) return;
		if (this.status === 409 && this.code === "group_route_version_conflict")
			return "version";
		if (
			[400, 404, 409].includes(this.status) &&
			this.code === "group_route_save_rejected"
		)
			return "rejected";
	}
}
export async function api<T>(
	path: string,
	method = "GET",
	body?: object
): Promise<T> {
	const response = await fetch("/api/admin/moonlight/" + path, {
		method,
		cache: "no-store",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const result = (await response.json()) as {
		success: boolean;
		message?: string;
		code?: string;
		request_id?: string;
		data: T;
	};
	if (!response.ok || !result.success || !result.data)
		throw new RequestError(
			result.message ?? String(response.status),
			response.status,
			result.code,
			result.request_id
		);
	return result.data;
}
