/* BitPOS LN edition (2026-12-06). See ln/PROVENANCE.md and bitpos_ln.h. */
#include "bitpos_ln.h"
#include "esp_http_client.h"
#include "esp_crt_bundle.h"
#include "esp_log.h"
#include "cJSON.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/idf_additions.h"
#include "esp_heap_caps.h"
#include <ctype.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>

typedef struct { char url[768]; char order[96]; unsigned attempt; uint32_t serial; } ln_job_t;
/* Everything here is created on the first Lightning tap and lives in PSRAM: internal RAM is reserved for Wi-Fi,
 * which aborts at boot when internal RAM is short (seen on hardware with boot-time allocation). */
static QueueHandle_t jobs;
static SemaphoreHandle_t lock;
typedef struct { ln_view_t view; char response[4096]; ln_job_t pending, working; } ln_mem_t;
static ln_mem_t *mem;
#define view (mem->view)
static atomic_uint generation, serial;

static void publish(const char *order,ln_state_t state,const char *bolt11,const char *sats,uint32_t job) {
    if(xSemaphoreTake(lock,portMAX_DELAY)!=pdTRUE)return;
    /* A newer request or a clear wins over a late answer. */
    if(job==atomic_load(&serial)) {
        view.state=state;snprintf(view.order,sizeof(view.order),"%s",order);
        snprintf(view.bolt11,sizeof(view.bolt11),"%s",bolt11?bolt11:"");
        snprintf(view.sats,sizeof(view.sats),"%s",sats?sats:"");
        view.generation=atomic_fetch_add(&generation,1)+1;
    }
    xSemaphoreGive(lock);
}
static bool bolt11_valid(const char *s) {
    size_t n=strlen(s);
    if(n<20||n>=LN_BOLT11_MAX||(strncmp(s,"lnbc",4)&&strncmp(s,"lntb",4)&&strncmp(s,"lnbcrt",6)))return false;
    for(size_t i=0;i<n;i++)if(!islower((unsigned char)s[i])&&!isdigit((unsigned char)s[i]))return false;
    return true;
}
static bool digits(const char *s) {
    if(!*s||strlen(s)>15)return false;
    for(;*s;s++)if(!isdigit((unsigned char)*s))return false;
    return true;
}
typedef struct { char *buf; size_t cap, used; bool overflow; } body_t;
static esp_err_t on_event(esp_http_client_event_t *e) {
    body_t *b=e->user_data;
    if(e->event_id==HTTP_EVENT_ON_DATA&&b) {
        if(b->used+(size_t)e->data_len>=b->cap){b->overflow=true;return ESP_OK;}
        memcpy(b->buf+b->used,e->data,(size_t)e->data_len);b->used+=(size_t)e->data_len;b->buf[b->used]=0;
    }
    return ESP_OK;
}
static void work(const ln_job_t *job) {
    /* <origin>/pay/<opaque>  →  <origin>/api/pay/<opaque>/ln/invoice */
    const char *pay=strstr(job->url,"/pay/");
    if(!pay){publish(job->order,LN_FAILED,NULL,NULL,job->serial);return;}
    char endpoint[900];
    int n=snprintf(endpoint,sizeof(endpoint),"%.*s/api%s/ln/invoice",(int)(pay-job->url),job->url,pay);
    if(n<=0||n>=(int)sizeof(endpoint)||strncmp(endpoint,"https://",8)){publish(job->order,LN_FAILED,NULL,NULL,job->serial);return;}
    char request[200];
    snprintf(request,sizeof(request),"{\"idempotencyKey\":\"mini-%s-%u\"}",job->order,job->attempt);
    char *response=mem->response;
    body_t body={response,sizeof(mem->response),0,false};response[0]=0;
    esp_http_client_config_t config={.url=endpoint,.method=HTTP_METHOD_POST,.crt_bundle_attach=esp_crt_bundle_attach,
        .timeout_ms=20000,.disable_auto_redirect=true,.max_redirection_count=0,.event_handler=on_event,.user_data=&body,.buffer_size=2048};
    esp_http_client_handle_t client=esp_http_client_init(&config);
    if(!client){publish(job->order,LN_FAILED,NULL,NULL,job->serial);return;}
    esp_http_client_set_header(client,"Content-Type","application/json");
    esp_http_client_set_post_field(client,request,(int)strlen(request));
    esp_err_t err=esp_http_client_perform(client);
    int status=err==ESP_OK?esp_http_client_get_status_code(client):0;
    esp_http_client_cleanup(client);
    ln_state_t state=LN_FAILED;char bolt11[LN_BOLT11_MAX]="",sats[24]="";
    cJSON *json=!body.overflow&&body.used?cJSON_Parse(response):NULL;
    if(status==200&&json) {
        cJSON *inv=cJSON_GetObjectItemCaseSensitive(json,"invoice");
        cJSON *b=cJSON_GetObjectItemCaseSensitive(inv,"bolt11"),*a=cJSON_GetObjectItemCaseSensitive(inv,"amountSat");
        if(cJSON_IsString(b)&&cJSON_IsString(a)&&bolt11_valid(b->valuestring)&&digits(a->valuestring)) {
            snprintf(bolt11,sizeof(bolt11),"%s",b->valuestring);snprintf(sats,sizeof(sats),"%s",a->valuestring);state=LN_READY;
        }
    } else if(json&&status>=400&&status<500) {
        cJSON *code=cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(json,"error"),"code");
        if(cJSON_IsString(code)&&(!strcmp(code->valuestring,"CONFIGURATION_REQUIRED")||!strcmp(code->valuestring,"PAYMENT_ASSET_UNAVAILABLE")||
           !strcmp(code->valuestring,"RESOURCE_NOT_FOUND")))state=LN_UNAVAILABLE;
    }
    cJSON_Delete(json);
    ESP_LOGI("BitPOS","BITPOS_LN_INVOICE http=%d state=%d sats=%s",status,(int)state,sats);
    publish(job->order,state,bolt11,sats,job->serial);
}
static void worker(void *arg) {
    (void)arg;
    for(;;)if(xQueueReceive(jobs,&mem->working,portMAX_DELAY)==pdTRUE)work(&mem->working);
}
static bool ensure_started(void) {
    if(jobs)return true;
    if(!lock)return false;
    mem=heap_caps_calloc(1,sizeof(ln_mem_t),MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT);
    QueueHandle_t q=mem?xQueueCreateWithCaps(1,sizeof(ln_job_t),MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT):NULL;
    if(!q){heap_caps_free(mem);mem=NULL;return false;}
    if(xTaskCreatePinnedToCoreWithCaps(worker,"ln_invoice",8192,NULL,2,NULL,tskNO_AFFINITY,MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT)!=pdPASS){
        vQueueDeleteWithCaps(q);heap_caps_free(mem);mem=NULL;return false;}
    jobs=q;return true;
}
/* Boot: only a mutex (internal, tiny). The worker, queue and buffers are made on the first tap. */
bool bitpos_ln_start(void) {
    if(!lock)lock=xSemaphoreCreateMutex();
    return lock!=NULL;
}
void bitpos_ln_request(const char *payment_url,const char *order_id,unsigned attempt) {
    if(!payment_url||!order_id||strlen(payment_url)>=768||strlen(order_id)>=96||!ensure_started())return;
    ln_job_t *jp=&mem->pending;
#define job (*jp)
    job.serial=atomic_fetch_add(&serial,1)+1;job.attempt=attempt;
    snprintf(job.url,sizeof(job.url),"%s",payment_url);snprintf(job.order,sizeof(job.order),"%s",order_id);
    publish(order_id,LN_LOADING,NULL,NULL,job.serial);
    xQueueOverwrite(jobs,&job);
#undef job
}
void bitpos_ln_clear(void) {
    if(!lock||!mem)return;
    uint32_t s=atomic_fetch_add(&serial,1)+1;publish("",LN_NONE,NULL,NULL,s);
}
void bitpos_ln_get(ln_view_t *out) {
    if(!lock||!mem){memset(out,0,sizeof(*out));return;}
    if(xSemaphoreTake(lock,portMAX_DELAY)==pdTRUE){*out=view;xSemaphoreGive(lock);}
}
uint32_t bitpos_ln_generation(void) {return atomic_load(&generation);}
