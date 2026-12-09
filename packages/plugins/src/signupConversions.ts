/**
 * Reports new sign-ups to the ad platforms that brought them, on managed cloud only.
 *
 * The host asks the plugin on the first sign-up pages and queues whatever it returns as
 * background jobs. The plugin owns its configuration (it reads its own environment), every
 * consent decision, and the calls to the ad platforms.
 */

export type SignupConversionJson =
  | string
  | number
  | boolean
  | null
  | SignupConversionJson[]
  | { [key: string]: SignupConversionJson };

export type SignupConversionUser = {
  id: string;
  createdAt: Date;
  /** The role the user picked during onboarding, once they have. */
  role?: string;
};

/** A conversion to send in the background. `id` dedupes it while queued. */
export type SignupConversionJob = {
  id: string;
  payload: { [key: string]: SignupConversionJson };
  /** `Set-Cookie` for the page response, set only once this job is queued. */
  setCookie?: string;
};

export type SignupConversionPage = {
  /** Conversions for the host to queue. */
  jobs: SignupConversionJob[];
};

export type SignupConversionContext = {
  request: Request;
  user: SignupConversionUser;
};

export interface SignupConversionsController {
  /** Called on a sign-up page for a signed-in user. */
  onSignupPage(context: SignupConversionContext): Promise<SignupConversionPage>;
  /** Sends one queued conversion. Throw only on errors worth retrying. */
  sendJob(job: SignupConversionJob): Promise<void>;
}

export interface SignupConversionsPlugin {
  create(): SignupConversionsController;
}
